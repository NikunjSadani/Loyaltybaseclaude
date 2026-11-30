'use client';

import React, { useState, useEffect, useMemo } from 'react';
import Link from '@/components/navigation/no-prefetch-link';
import { useParams, useRouter } from 'next/navigation';
import {
  ArrowLeft, AlertTriangle, LayoutGrid, LayoutList, ChevronRight,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Spinner } from '@/components/ui/spinner';
import { KYCStatus } from '@/types';
import { kycHrefFor, kycFiledViaNote } from '@/lib/sales-kyc-link';
import { KycCardLink } from '@/components/sales/KycCardLink';
import {
  pctBg, pctBarColor, PERIODS, CURRENT_MONTH,
  getPrimaryParam,
} from '@/lib/targets';
import { fmtAchieved, fmtTarget, fmtTargetWithUnit, displayPct, formatPairLine } from '@/lib/target-display';
import { TargetStatusLine } from '@/components/target-status-line';
import { kycOrderRank } from '@/lib/kyc-order';
import { istDateKey } from '@/lib/ist-date';
import { useOutletTypeLabels } from '@/lib/platform/use-outlet-type-labels';

/* ─── Outlet metadata ───────────────────────────────────────────────────────── */

type OutletType = 'SSS' | 'WHOLESALER' | 'SUB_STOCKIST';

interface OutletMeta {
  id: string;
  outletCode: string;
  name: string;
  location: string;
  type: OutletType;
  kycStatus: KYCStatus;
  kycId: string;
  /** K2: the owner's KYC was filed via ANOTHER outlet this caller cannot open (status shown, no link). */
  kycFiledViaOutletCode?: string;
  beat: string;
  district?: string;
  state?: string;
  programName?: string;
}

/* ─── Real per-outlet target data (GET /api/sales/team/[memberId]/outlet-targets) ─ */

interface KpiCol { code: string; name: string; unit: string; isPrimary: boolean; }
type OutletKpis = Record<string, { target: number | null; achieved: number | null; pace: number | null }>;

/** A single KPI's achievement % for an outlet, or null when it has no target for that KPI. */
function kpiPct(kpis: OutletKpis, code: string | null): number | null {
  if (!code) return null;
  const k = kpis[code];
  if (k && k.target && k.target > 0 && k.achieved !== null && k.achieved !== undefined) return displayPct(k.achieved, k.target);
  return null; // no target or no sales data → sorted last
}

/** Overall achievement % for an outlet = its primary KPI's pct, else the avg of KPIs with a target. */
function outletOverallPct(kpis: OutletKpis, primaryCode: string | null): number | null {
  // null = nothing to score (no target at all, or no sales data) → badge "—", sorted LAST (round-5 #2).
  const has = (k: { achieved: number | null } | undefined) => !!k && k.achieved !== null && k.achieved !== undefined;
  if (primaryCode) {
    const k = kpis[primaryCode];
    if (k && k.target && k.target > 0) return has(k) ? displayPct(k.achieved ?? 0, k.target) : null;
  }
  const withTarget = Object.values(kpis).filter((k) => k.target && k.target > 0 && has(k));
  if (withTarget.length === 0) return null;
  // Floored mean (owner 2026-11-27) — and never 100 while ANY KPI is still short (audit #6).
  const pcts = withTarget.map((k) => displayPct(k.achieved ?? 0, k.target ?? 0));
  const mean = Math.floor(pcts.reduce((a, b) => a + b, 0) / pcts.length);
  return pcts.every((x) => x >= 100) ? mean : Math.min(99, mean);
}

/** Ascending by a nullable %, nulls (nothing to score) LAST. */
function byPctNullsLast(pa: number | null, pb: number | null): number {
  if (pa === null && pb === null) return 0;
  if (pa === null) return 1;
  if (pb === null) return -1;
  return pa - pb;
}


/* (member + outlet data wired to /api/sales/team/[memberId] and /api/sales/team/[memberId]/outlets) */

/* ─── KYC badge config ──────────────────────────────────────────────────────── */

const kycBadge: Record<KYCStatus, { variant: 'success' | 'warning' | 'danger' | 'info' | 'default'; label: string }> = {
  [KYCStatus.APPROVED]:              { variant: 'success', label: 'Approved'      },
  [KYCStatus.PENDING]:               { variant: 'warning', label: 'Draft'         },
  [KYCStatus.DRAFT]:                 { variant: 'warning', label: 'Pending'       },
  [KYCStatus.SUBMITTED]:             { variant: 'info',    label: 'Submitted'     },
  [KYCStatus.UNDER_REVIEW]:          { variant: 'info',    label: 'In Review'     },
  [KYCStatus.PENDING_SO_APPROVAL]:   { variant: 'warning', label: 'Awaiting SO'   },
  [KYCStatus.PENDING_ASM_APPROVAL]:  { variant: 'warning', label: 'Awaiting ASM'  },
  [KYCStatus.PENDING_RSM_APPROVAL]:  { variant: 'warning', label: 'Awaiting RSM'  },
  [KYCStatus.PENDING_GIFSY]:         { variant: 'info',    label: 'Gifsy Review'  },
  [KYCStatus.REJECTED]:              { variant: 'danger',  label: 'Rejected'      },
  [KYCStatus.RE_UPLOAD_REQUIRED]:    { variant: 'danger',  label: 'Rejected'      },
  [KYCStatus.RESUBMISSION_REQUIRED]: { variant: 'danger',  label: 'Rejected'      },
  [KYCStatus.RE_KYC_REQUIRED]:       { variant: 'warning', label: 'Re-KYC'        },
  [KYCStatus.NOT_STARTED]:           { variant: 'default', label: 'KYC Pending'   },
  [KYCStatus.NOT_INTERESTED]:        { variant: 'default', label: 'Not Interested'},
};

/* ─── Pace strip ────────────────────────────────────────────────────────────── */

function paceStrip(achievePct: number, period: string): string {
  const [year, month] = period.split('-').map(Number);
  // "Today" resolved in IST (prod/SSR runs UTC; an off-IST clock skews pacing by a day at boundaries).
  const key         = istDateKey(new Date()); // "YYYY-MM-DD" in Asia/Kolkata
  const daysInMonth = new Date(year, month, 0).getDate();
  const isCurrentMonth =
    Number(key.slice(0, 4)) === year && Number(key.slice(5, 7)) === month;
  const elapsed = isCurrentMonth ? Number(key.slice(8, 10)) : daysInMonth;
  const timePct = Math.round((elapsed / daysInMonth) * 100);
  const gap     = timePct - achievePct;
  if (gap <= 0)  return 'bg-emerald-400';
  if (gap <= 15) return 'bg-amber-400';
  return 'bg-red-400';
}

/* ─── Filter constants ──────────────────────────────────────────────────────── */

const TYPE_FILTERS: { value: OutletType | 'ALL'; label: string }[] = [
  { value: 'ALL',          label: 'All'          },
  { value: 'SSS',          label: 'SSS'          },
  { value: 'WHOLESALER',   label: 'Wholesaler'   },
  { value: 'SUB_STOCKIST', label: 'Sub-Stockist' },
];

/* ─── Page ──────────────────────────────────────────────────────────────────── */

export default function MemberOutletsPage() {
  const router   = useRouter();
  const params   = useParams();
  const memberId = Array.isArray(params.memberId) ? params.memberId[0] : (params.memberId ?? '');

  const [member,     setMember]     = useState<{ name: string; role: string; territory: string } | null>(null);
  const [allOutlets, setAllOutlets] = useState<OutletMeta[]>([]);
  const [period,     setPeriod]     = useState(CURRENT_MONTH);
  const [loading,    setLoading]    = useState(true);
  const [kpiColumns, setKpiColumns] = useState<KpiCol[]>([]);
  const [targetsByOutlet, setTargetsByOutlet] = useState<Record<string, OutletKpis>>({});
  const [view,       setView]       = useState<'table' | 'cards'>('cards');
  const [typeFilter, setTypeFilter] = useState<OutletType | 'ALL'>('ALL');
  // Per-tenant outlet-type display labels; falls back to the TYPE_FILTERS labels until resolved.
  const { label: outletTypeLabel } = useOutletTypeLabels();
  const [beatFilter, setBeatFilter] = useState<string>('ALL');
  const [programFilter, setProgramFilter] = useState<string>('ALL');
  // KPI chosen in the Team view → sort outlets ascending by that KPI (lowest first); '' = default.
  const [kpiSort, setKpiSort] = useState<string>('');

  // Cards on mobile, table on desktop
  useEffect(() => {
    const update = () => setView(window.innerWidth < 768 ? 'cards' : 'table');
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);

  // Carry the Team-view filters (outletType / program / kpi) passed in the URL query.
  useEffect(() => {
    const sp = new URLSearchParams(window.location.search);
    const t = sp.get('outletType'); if (t) setTypeFilter(t as OutletType | 'ALL');
    const p = sp.get('program'); if (p) setProgramFilter(p);
    const k = sp.get('kpi'); if (k) setKpiSort(k);
  }, []);

  // Fetch member info + outlets from API
  useEffect(() => {
    if (!memberId) return;
    Promise.all([
      fetch(`/api/sales/team/${memberId}`).then((r) => r.json()),
      fetch(`/api/sales/team/${memberId}/outlets`).then((r) => r.json()),
    ]).then(([mBody, oBody]) => {
      if (mBody.success) {
        const md = mBody.data.member;
        setMember({ name: md.name, role: md.roleLabel ?? md.role, territory: md.territory });
      }
      if (oBody.success) {
        setAllOutlets(oBody.data.outlets ?? []);
      }
    }).catch(() => {}).finally(() => setLoading(false));
  }, [memberId]);

  // Real per-outlet KPI target vs achievement for the selected month, scoped to this member.
  useEffect(() => {
    if (!memberId) return;
    fetch(`/api/sales/team/${memberId}/outlet-targets?period=${encodeURIComponent(period)}`)
      .then((r) => r.json())
      .then((body) => {
        if (body.success) {
          setKpiColumns(body.data.kpiColumns ?? []);
          const map: Record<string, OutletKpis> = {};
          for (const row of (body.data.rows ?? []) as { outletCode: string; kpis: OutletKpis }[]) {
            map[row.outletCode] = row.kpis;
          }
          setTargetsByOutlet(map);
        } else {
          setKpiColumns([]); setTargetsByOutlet({});
        }
      })
      .catch(() => { setKpiColumns([]); setTargetsByOutlet({}); });
  }, [memberId, period]);

  const params2 = kpiColumns;
  const primaryCode = getPrimaryParam(kpiColumns)?.code ?? null;
  const periodLabel = PERIODS.find((p) => p.value === period)?.label ?? period;

  const kpisFor = (o: OutletMeta): OutletKpis => targetsByOutlet[o.outletCode] ?? {};

  // All beats from this member's outlets
  const allBeats = useMemo(() => {
    const beats = new Set(allOutlets.map((o) => o.beat).filter(Boolean));
    return ['ALL', ...Array.from(beats).sort()];
  }, [allOutlets]);

  const allPrograms = useMemo(() => {
    const progs = new Set(allOutlets.map((o) => o.programName).filter((v): v is string => !!v));
    return ['ALL', ...Array.from(progs).sort()];
  }, [allOutlets]);

  // Apply filters
  const visibleOutlets = useMemo(() => allOutlets.filter((o) => {
    const matchesType = typeFilter === 'ALL' || o.type === typeFilter;
    const matchesBeat = beatFilter === 'ALL' || o.beat === beatFilter;
    const matchesProgram = programFilter === 'ALL' || o.programName === programFilter;
    return matchesType && matchesBeat && matchesProgram;
  }), [allOutlets, typeFilter, beatFilter, programFilter]);

  // Owner-specified outlet order (2026-07-03): Approved → Re-KYC → Rejected →
  // Pending → Not Interested (see kycOrderRank). Within Approved, worst performer
  // first (actionable); within every other bucket, alphabetical by name.
  const sortedOutlets = useMemo(() => {
    return [...visibleOutlets].sort((a, b) => {
      const ra = kycOrderRank(a.kycStatus);
      const rb = kycOrderRank(b.kycStatus);
      if (ra !== rb) return ra - rb;
      if (ra === 0) {
        // A KPI chosen in the Team view sorts ascending by THAT KPI (no-target outlets last);
        // otherwise the existing overall-% worst-first order.
        if (kpiSort) {
          const pa = kpiPct(kpisFor(a), kpiSort);
          const pb = kpiPct(kpisFor(b), kpiSort);
          if (pa === null && pb === null) return a.name.localeCompare(b.name);
          if (pa === null) return 1;
          if (pb === null) return -1;
          if (pa !== pb) return pa - pb;
          return a.name.localeCompare(b.name);
        }
        return byPctNullsLast(outletOverallPct(kpisFor(a), primaryCode), outletOverallPct(kpisFor(b), primaryCode))
          || a.name.localeCompare(b.name);
      }
      return a.name.localeCompare(b.name);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visibleOutlets, targetsByOutlet, primaryCode, kpiSort]);

  const approvedCount = visibleOutlets.filter((o) => o.kycStatus === KYCStatus.APPROVED).length;
  const filteredCount = allOutlets.length - visibleOutlets.length;

  // Show beat filter only when member spans multiple beats
  const showBeatFilter = allBeats.length > 2;

  const monthlyPeriods = useMemo(() => PERIODS.filter((p) => !p.value.includes('Q')), []);

  if (!loading && !member) {
    return (
      <div className="flex flex-col items-center justify-center min-h-48 gap-3">
        <AlertTriangle className="h-8 w-8 text-gray-300" />
        <p className="text-sm text-gray-400">Member not found</p>
        <Link href="/sales/team" className="text-xs text-[#16a34a] font-semibold hover:underline">
          Back to team
        </Link>
      </div>
    );
  }

  return (
    <div className="space-y-2.5 fade-in">

      {/* Back nav + title */}
      <div className="flex items-center gap-2">
        {/* Return to wherever the user came from (the parent team list). Using the raw
            /sales/team/{memberId} route would land on this leaf's own (empty) team view. */}
        <button
          type="button"
          onClick={() => router.back()}
          className="p-1.5 rounded-lg hover:bg-gray-100 transition-colors text-gray-500 shrink-0"
          aria-label="Back"
        >
          <ArrowLeft className="h-4 w-4" />
        </button>
        <div className="min-w-0">
          <h1 className="text-lg font-bold text-gray-900 leading-tight truncate">
            {member?.name ?? '…'}&apos;s Outlets
          </h1>
          <p className="text-xs text-gray-400">
            {member?.role} · {member?.territory} ·{' '}
            <span className="font-medium text-gray-600">{allOutlets.length} outlets</span>
          </p>
        </div>
        {/* View toggle */}
        <div className="ml-auto flex bg-gray-100 rounded-lg p-0.5 gap-0.5 shrink-0">
          {([
            { v: 'table', Icon: LayoutList,  label: 'Table' },
            { v: 'cards', Icon: LayoutGrid,  label: 'Cards' },
          ] as const).map(({ v, Icon, label }) => (
            <button
              key={v}
              onClick={() => setView(v)}
              aria-label={label}
              title={label}
              className={`p-2 rounded-md transition-all ${view === v ? 'bg-white text-[#16a34a] shadow-sm' : 'text-gray-400 hover:text-gray-600'}`}
            >
              <Icon className="h-4 w-4" />
            </button>
          ))}
        </div>
      </div>

      {/* Filter strip — wraps so every filter stays visible on a narrow phone */}
      <div className="flex flex-wrap items-center gap-2">
        {/* Period */}
        <div className="relative shrink-0">
          <select
            value={period}
            onChange={(e) => setPeriod(e.target.value)}
            className="appearance-none text-[11px] font-semibold border border-gray-200 rounded-full pl-2.5 pr-6 py-1 bg-white text-gray-800 focus:outline-none focus:border-[#16a34a] cursor-pointer transition-colors"
          >
            {monthlyPeriods.map((p) => (
              <option key={p.value} value={p.value}>{p.label}</option>
            ))}
          </select>
          <svg className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 h-2.5 w-2.5 text-gray-400" viewBox="0 0 10 6" fill="none">
            <path d="M1 1l4 4 4-4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
          </svg>
        </div>

        <div className="h-4 w-px bg-gray-200 shrink-0" />

        {/* Beat (only when member spans multiple beats) */}
        {showBeatFilter && (
          <div className="relative shrink-0">
            <select
              value={beatFilter}
              onChange={(e) => setBeatFilter(e.target.value)}
              className={`appearance-none text-[11px] font-semibold border rounded-full pl-2.5 pr-6 py-1 bg-white focus:outline-none transition-colors cursor-pointer ${
                beatFilter !== 'ALL' ? 'border-[#16a34a] text-[#16a34a]' : 'border-gray-200 text-gray-600 focus:border-[#16a34a]'
              }`}
            >
              {allBeats.map((beat) => (
                <option key={beat} value={beat}>{beat === 'ALL' ? 'All Beats' : beat}</option>
              ))}
            </select>
            <svg className={`pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 h-2.5 w-2.5 ${beatFilter !== 'ALL' ? 'text-[#16a34a]' : 'text-gray-400'}`} viewBox="0 0 10 6" fill="none">
              <path d="M1 1l4 4 4-4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
            </svg>
          </div>
        )}

        {/* Type */}
        <div className="relative shrink-0">
          <select
            value={typeFilter}
            onChange={(e) => setTypeFilter(e.target.value as OutletType | 'ALL')}
            className={`appearance-none text-[11px] font-semibold border rounded-full pl-2.5 pr-6 py-1 bg-white focus:outline-none transition-colors cursor-pointer ${
              typeFilter !== 'ALL' ? 'border-[#16a34a] text-[#16a34a]' : 'border-gray-200 text-gray-600 focus:border-[#16a34a]'
            }`}
          >
            {TYPE_FILTERS.map((f) => (
              <option key={f.value} value={f.value}>{f.value === 'ALL' ? 'All Types' : outletTypeLabel(f.value, f.label)}</option>
            ))}
          </select>
          <svg className={`pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 h-2.5 w-2.5 ${typeFilter !== 'ALL' ? 'text-[#16a34a]' : 'text-gray-400'}`} viewBox="0 0 10 6" fill="none">
            <path d="M1 1l4 4 4-4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
          </svg>
        </div>

        {/* Program (carried from the Team view; shown when this member spans >1 program) */}
        {allPrograms.length > 2 && (
          <div className="relative shrink-0">
            <select
              value={programFilter}
              onChange={(e) => setProgramFilter(e.target.value)}
              className={`appearance-none text-[11px] font-semibold border rounded-full pl-2.5 pr-6 py-1 bg-white focus:outline-none transition-colors cursor-pointer ${
                programFilter !== 'ALL' ? 'border-[#16a34a] text-[#16a34a]' : 'border-gray-200 text-gray-600 focus:border-[#16a34a]'
              }`}
            >
              {allPrograms.map((p) => (
                <option key={p} value={p}>{p === 'ALL' ? 'All Programs' : p}</option>
              ))}
            </select>
            <svg className={`pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 h-2.5 w-2.5 ${programFilter !== 'ALL' ? 'text-[#16a34a]' : 'text-gray-400'}`} viewBox="0 0 10 6" fill="none">
              <path d="M1 1l4 4 4-4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
            </svg>
          </div>
        )}

        {/* KPI sort (carried from the Team view; sorts outlets ascending by that KPI) */}
        {kpiColumns.length > 0 && (
          <div className="relative shrink-0">
            <select
              value={kpiSort}
              onChange={(e) => setKpiSort(e.target.value)}
              className={`appearance-none text-[11px] font-semibold border rounded-full pl-2.5 pr-6 py-1 bg-white focus:outline-none transition-colors cursor-pointer ${
                kpiSort !== '' ? 'border-[#16a34a] text-[#16a34a]' : 'border-gray-200 text-gray-600 focus:border-[#16a34a]'
              }`}
            >
              <option value="">Sort: Default</option>
              {kpiColumns.map((k) => (
                <option key={k.code} value={k.code}>Sort: {k.name}</option>
              ))}
            </select>
            <svg className={`pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 h-2.5 w-2.5 ${kpiSort !== '' ? 'text-[#16a34a]' : 'text-gray-400'}`} viewBox="0 0 10 6" fill="none">
              <path d="M1 1l4 4 4-4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
            </svg>
          </div>
        )}
      </div>

      {/* No outlets in tree */}
      {allOutlets.length === 0 && (
        <div className="flex flex-col items-center gap-3 py-10 bg-gray-50 rounded-2xl border border-gray-100">
          <AlertTriangle className="h-8 w-8 text-gray-300" />
          <p className="text-sm font-medium text-gray-500">No outlet data available</p>
          <p className="text-xs text-gray-400 text-center px-6">
            Outlet performance data is not yet linked for this member.
          </p>
        </div>
      )}

      {loading && allOutlets.length > 0 ? (
        <div className="flex items-center justify-center min-h-48"><Spinner size="lg" /></div>
      ) : kpiColumns.length === 0 && allOutlets.length > 0 ? (
        <div className="flex flex-col items-center gap-3 py-8 bg-amber-50 rounded-2xl border border-amber-100">
          <AlertTriangle className="h-8 w-8 text-amber-400" />
          <p className="text-sm text-amber-700 font-medium">No targets set for {periodLabel}</p>
          <p className="text-xs text-amber-500">Targets for this member&apos;s outlets haven&apos;t been uploaded for this month yet</p>
        </div>
      ) : kpiColumns.length > 0 && allOutlets.length > 0 ? (
        <>
          {/* ── TABLE VIEW ── */}
          {view === 'table' && visibleOutlets.length > 0 && (
            <div className="bg-white rounded-2xl border border-gray-200 overflow-hidden">
              <div className="px-4 py-3 border-b border-gray-100 flex items-center justify-between shrink-0">
                <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide">
                  {periodLabel} · {member?.territory}
                </p>
                <div className="flex items-center gap-1.5 text-xs text-gray-400">
                  <span>{visibleOutlets.length} outlets</span>
                  {filteredCount > 0 && <span className="text-gray-300">· {filteredCount} filtered</span>}
                  {approvedCount < visibleOutlets.length && (
                    <span className="text-amber-500">· {visibleOutlets.length - approvedCount} KYC pending</span>
                  )}
                </div>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-left" style={{ minWidth: `${180 + params2.length * 105}px` }}>
                  <thead className="border-b border-gray-100 bg-gray-50/50">
                    <tr className="text-[10px] font-semibold text-gray-400 uppercase tracking-wide">
                      <th className="py-3 pl-4 pr-3 sticky left-0 bg-gray-50/80 z-10 min-w-[160px]">Outlet</th>
                      {params2.map((p) => (
                        <th key={p.code} className="py-3 px-3 min-w-[92px]">
                          <span className="block truncate max-w-[88px]">{p.name}</span>
                          <span className="block font-normal text-gray-300 normal-case">{p.unit}</span>
                        </th>
                      ))}
                      <th className="py-3 pl-3 pr-4 w-8" />
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-50">
                    {visibleOutlets.map((outlet) => {
                      const isApproved = outlet.kycStatus === KYCStatus.APPROVED;
                      const kpis = kpisFor(outlet);
                      const avgPct = isApproved ? outletOverallPct(kpis, primaryCode) : null;
                      return (
                        <tr
                          key={outlet.id}
                          className="hover:bg-gray-50 transition-colors group cursor-pointer"
                        >
                          <td className="py-2.5 pl-4 pr-3 sticky left-0 bg-white group-hover:bg-gray-50 z-10 transition-colors">
                            <div className="min-w-0">
                              <p className="text-xs font-semibold text-gray-900 truncate max-w-[110px]">{outlet.name}</p>
                              <div className="flex items-center gap-1 mt-0.5 flex-wrap">
                                <Badge variant={kycBadge[outlet.kycStatus].variant} className="text-[8px] px-1 py-0">
                                  {kycBadge[outlet.kycStatus].label}
                                </Badge>
                                {/* Overall % pill only when there IS a score (staging B2): the KPI cells say "No sales yet". */}
                                {isApproved && avgPct !== null && (
                                  <span className={`text-[9px] font-bold px-1 py-0.5 rounded-full ${pctBg(avgPct)}`} data-testid="outlet-overall-pct">
                                    {`${avgPct}%`}
                                  </span>
                                )}
                              </div>
                            </div>
                          </td>
                          {/* Show every outlet's real target/achieved numbers — not just
                              approved. A genuinely empty value still renders "–"; we no
                              longer gate the cell on kycStatus. */}
                          {params2.map((p) => {
                            const k = kpis[p.code];
                            const achieved = k?.achieved ?? null;
                            const target   = k?.target ?? null;
                            if (achieved === null && target === null) {
                              return (
                                <td key={p.code} className="px-3 py-2.5 text-center">
                                  <span className="text-[10px] text-gray-300">—</span>
                                </td>
                              );
                            }
                            // No target for this KPI here → a neutral figure with "—", never a red "0%" pill (audit #7).
                            if (!(target !== null && target > 0)) {
                              return (
                                <td key={p.code} className="px-3 py-2.5 min-w-[96px]" data-testid="ach-cell-no-target">
                                  <span className="text-xs font-semibold text-gray-500">
                                    {/* Data, no target → "₹8,640 so far" (staging B1). */}
                                    {formatPairLine(achieved, target, p.unit)}
                                  </span>
                                </td>
                              );
                            }
                            // Display-only (lib/target-display, owner 2026-11-27).
                            const pp     = displayPct(achieved ?? 0, target);
                            // No sales data → neutral cell, no % pill ("No sales yet" below) — round-3 #2.
                            const noData = achieved === null;
                            const cellBg = noData ? '' : pp >= 100 ? 'bg-emerald-50' : pp >= 80 ? 'bg-amber-50' : pp >= 60 ? 'bg-orange-50' : 'bg-rose-50';
                            return (
                              <td key={p.code} className={`px-3 py-2.5 min-w-[96px] ${cellBg}`}>
                                <div className="flex items-baseline justify-between gap-1">
                                  {/* No sales data → the shared pair line, ONCE (round-9 #3/#7). */}
                                  {noData ? (
                                    <span className="text-xs font-semibold text-gray-400">{formatPairLine(null, target, p.unit)}</span>
                                  ) : (
                                    <span className="text-xs font-semibold text-gray-800">
                                      {fmtAchieved(achieved, p.unit, target)}
                                      <span className="text-[10px] font-normal text-gray-400"> /{fmtTarget(target, p.unit, achieved)}</span>
                                    </span>
                                  )}
                                  {!noData && <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded-full whitespace-nowrap ${pctBg(pp)}`}>{pp}%</span>}
                                </div>
                                <TargetStatusLine target={target} achieved={achieved} unit={p.unit} className="mt-0.5" />
                              </td>
                            );
                          })}
                          <td className="pl-3 pr-4 py-2.5">
                            <ChevronRight className="h-4 w-4 text-gray-300 group-hover:text-gray-500 transition-colors" />
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Empty state */}
          {visibleOutlets.length === 0 && (
            <div className="flex flex-col items-center gap-2 py-12 bg-gray-50 rounded-2xl border border-gray-100">
              <AlertTriangle className="h-7 w-7 text-gray-300" />
              <p className="text-sm text-gray-400">No outlets match the selected filters</p>
              <button
                onClick={() => { setTypeFilter('ALL'); setBeatFilter('ALL'); setProgramFilter('ALL'); }}
                className="text-xs text-[#16a34a] font-semibold hover:underline mt-1"
              >
                Clear all filters
              </button>
            </div>
          )}

          {/* ── CARDS VIEW ── */}
          {view === 'cards' && visibleOutlets.length > 0 && (
            <div className="space-y-3">
              {sortedOutlets.map((outlet) => {
                const kpis       = kpisFor(outlet);
                const svParam    = getPrimaryParam(params2);
                // Exclude the actual headline KPI by code — getPrimaryParam falls back to params2[0]
                // when none is flagged primary, so !isPrimary would duplicate params2[0] in the grid.
                const kpiParams  = params2.filter((p) => p.code !== svParam?.code);

                const svK        = svParam ? kpis[svParam.code] : undefined;
                const svPct      = svParam && svK?.target ? displayPct(svK.achieved ?? 0, svK.target) : 0;
                // Colored pace strip whenever this outlet has a primary target (any KYC status); gray otherwise.
                // No target OR no sales data → neutral grey strip (never a red "behind" strip for "No sales yet").
                const stripClass = svK?.target && svK.achieved !== null && svK.achieved !== undefined ? paceStrip(svPct, period) : 'bg-gray-100';

                return (
                  <KycCardLink
                    key={outlet.id}
                    // No submission yet → start wizard (else the empty kycId yields a dead
                    // /sales/kyc/ → "KYC not found"). With a kycId → detail deep-link. K2: no link
                    // (plain card + note) when the owner's KYC was filed via another outlet.
                    href={kycHrefFor(outlet)}
                    className="block bg-white rounded-2xl border border-gray-200 overflow-hidden shadow-sm hover:shadow-md transition-all active:scale-[0.99]"
                  >
                    {/* Traffic-light pace strip */}
                    <div className={`h-1 ${stripClass}`} />

                    {/* Header */}
                    <div className="flex items-center gap-3 px-4 py-2.5">
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2">
                          <p className="text-base font-bold text-gray-900 truncate">{outlet.name}</p>
                          {/* Show the KYC-status badge for EVERY outlet, incl. Approved
                              (owner 2026-07-03) — matches the table view. */}
                          <Badge variant={kycBadge[outlet.kycStatus].variant} className="shrink-0 text-[9px]">
                            {kycBadge[outlet.kycStatus].label}
                          </Badge>
                        </div>
                        <p className="text-[11px] text-gray-400 mt-0.5">{outlet.location} · {outlet.beat}</p>
                        {kycFiledViaNote(outlet) && (
                          <p className="text-[10px] text-gray-500 leading-tight" data-testid="kyc-filed-via">{kycFiledViaNote(outlet)}</p>
                        )}
                      </div>
                      <ChevronRight className="h-4 w-4 text-gray-300 shrink-0" />
                    </div>

                    {/* Targets/achievements shown for EVERY outlet regardless of KYC
                        status (owner 2026-07-03); no target uploaded → neutral note, not a lock. */}
                    {Object.keys(kpis).length === 0 ? (
                      <div className="border-t border-gray-50 px-4 py-1.5 flex items-center gap-1.5">
                        <p className="text-[11px] text-gray-400">No targets uploaded for this outlet this month</p>
                      </div>
                    ) : (
                      <>
                        {/* Monthly Target progress bar */}
                        {svParam && svK && (
                          <div className="px-4 pt-2 pb-2.5 border-t border-gray-200">
                            {/* flex-wrap: at 360 px the figures drop below the KPI name instead of squeezing it. */}
                            <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 mb-1" data-testid="kpi-primary-row">
                              <span className="text-[11px] font-semibold text-gray-600 min-w-0">{svParam.name}</span>
                              <div className="flex items-center gap-1.5 ml-auto">
                                <span className="text-[14px] font-bold text-gray-800">
                                  {/* No data OR no target → the shared pair line (staging A1/B1): "No sales yet · target X" /
                                      "₹8,640 so far" / "—" — never "No sales yet · target —" or "₹8,640 /—". */}
                                  {(svK.achieved) === null || (svK.achieved) === undefined || !((svK.target ?? 0) > 0)
                                    ? <span className="text-[13px] font-semibold text-gray-400">{formatPairLine(svK.achieved ?? null, svK.target ?? null, svParam.unit)}</span>
                                    : <>{fmtAchieved(svK.achieved, svParam.unit, svK.target)}<span className="text-[12px] text-gray-400 font-normal"> /{(svK.target ?? 0) > 0 ? fmtTargetWithUnit(svK.target, svParam.unit, svK.achieved) : '—'}</span></>}
                                </span>
                                {/* No target → "—", never a red 0% pill (re-audit #4). */}
                                {(svK.target ?? 0) > 0 && svK.achieved !== null && svK.achieved !== undefined && (
                                  <span className={`text-[11px] font-bold px-1.5 py-0.5 rounded-full ${pctBg(svPct)}`}>{svPct}%</span>
                                )}
                              </div>
                            </div>
                            {/* No target or no sales data → no empty grey bar (round-6 #9). */}
                            {(svK.target ?? 0) > 0 && svK.achieved !== null && svK.achieved !== undefined && (
                              <div className="h-1.5 bg-gray-100 rounded-full overflow-hidden">
                                <div className={`h-full rounded-full ${pctBarColor(svPct)}`} style={{ width: `${Math.max(0, Math.min(svPct, 100))}%` }} />
                              </div>
                            )}
                            <TargetStatusLine target={svK.target} achieved={svK.achieved} unit={svParam.unit} variant="primary"
                              className="mt-1.5" testId={`outlet-kpi-status-${outlet.outletCode}-${svParam.code}`} />
                          </div>
                        )}

                        {/* KPI grid */}
                        {kpiParams.length > 0 && (
                          <div className="border-t border-gray-200 px-4 pt-2.5 pb-3 grid grid-cols-2 gap-x-3 gap-y-3">
                            {kpiParams.map((p) => {
                              const k  = kpis[p.code];
                              const pp = k?.target ? displayPct(k.achieved ?? 0, k.target) : 0;
                              return (
                                <div key={p.code} className="border-l-[3px] border-gray-200 pl-2">
                                  <p className="text-[11px] font-semibold text-gray-600 truncate leading-tight">{p.name}</p>
                                  <div className="flex flex-wrap items-center justify-between gap-x-1 gap-y-0.5 mt-0.5" data-testid={`kpi-tile-figures-${p.code}`}>
                                    <p className="text-[15px] font-bold text-gray-900 leading-tight min-w-0">
                                      {/* No sales data → the shared pair line "No sales yet · target X" (round-8 #6), never "—/X". */}
                                      {/* No data OR no target → the shared pair line (staging A1/B1): never "target —" / "/—". */}
                                      {(k?.achieved) === null || (k?.achieved) === undefined || !((k?.target ?? 0) > 0)
                                        ? <span className="text-[13px] font-semibold text-gray-400">{formatPairLine(k?.achieved ?? null, k?.target ?? null, p.unit)}</span>
                                        : <>
                                      {fmtAchieved(k?.achieved ?? null, p.unit, k?.target)}
                                      <span className="text-[12px] font-semibold text-gray-500"> /{(k?.target ?? 0) > 0 ? fmtTarget(k?.target ?? null, p.unit, k?.achieved) : '—'}</span>
                                        </>}
                                    </p>
                                    {/* No target → "—", never a red 0% pill (re-audit #4). */}
                                    {(k?.target ?? 0) > 0 && k?.achieved !== null && k?.achieved !== undefined && (
                                      <span className={`text-[12px] font-bold px-1.5 py-0.5 rounded-full ${pctBg(pp)}`} data-testid={`kpi-tile-pct-${p.code}`}>{pp}%</span>
                                    )}
                                  </div>
                                  <TargetStatusLine target={k?.target} achieved={k?.achieved} unit={p.unit} className="mt-0.5"
                                    testId={`outlet-kpi-status-${outlet.outletCode}-${p.code}`} />
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </>
                    )}
                  </KycCardLink>
                );
              })}
            </div>
          )}
        </>
      ) : null}
    </div>
  );
}
