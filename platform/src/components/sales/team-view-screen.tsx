'use client';

/**
 * TeamViewScreen — the redesigned, recursive sales Team view (platform-wide).
 *
 * Shared by `/sales/team` (root = caller) and `/sales/team/[memberId]` (drill-down). Layout:
 *   My Team header → Filters (Outlet type · Program · KPI) → 4 summary cards (filtered) →
 *   per-member list. The KPI filter has TWO modes (keyed on the response `mode`):
 *     • OVERVIEW (default): each member renders as an EXPANDED card — header (score badge) +
 *       a 2-column grid of every KPI's achievement %. The 4th summary card is "Avg Score".
 *     • SINGLE (a specific KPI chosen): the compact row scored by that one KPI's
 *       outlets-achieved %, worst-first. The 4th summary card is "Avg Target".
 * Tapping a member with a team drills into their team (filters carried in the URL); tapping a
 * leaf (ISR, no team) opens that member's outlets page. Default order = as returned (backend
 * sorts ascending by score / achievement); the Sort pill can reorder by the money KPI's gap.
 *
 * MONEY LINE (owner-approved 2026-12-15, platform-wide): under each member's name, "<KPI>: N of M outlets
 * at target" (the counts behind the KPI %) and the absolute achieved / target of `moneyKpi` — BOTH over the
 * SAME KYC-approved outlets ("Same outlets + label both") (OVERVIEW → the primary "Total" KPI; SINGLE → the selected KPI) +
 * "to go" / "✓ Achieved" + a thin progress bar; a full-width TEAM total strip under the tiles (server-
 * aggregated over the UNIQUE outlets in scope, never a sum of the rows); a collapsible per-KPI team
 * breakdown (open on a drill-down); and a client-side Sort control on its own row, persisted in the URL
 * (Lowest score / % = server order, default · Most to go · Closest to target). TENANT FLAG `teamBadgeSalesVsTarget`
 * (owner 2026-12-22, Bajaj): when the OVERVIEW response carries `badgeBasis: SALES_VS_TARGET`, each member badge is
 * the server's ₹ sales ÷ ₹ target of the card's ₹ line (`salesPct`) and the sort offers Lowest / Highest achievement
 * by it; without it (Deoleo, single-KPI views) everything is as before. Population everywhere:
 * KYC-approved, active outlets (owner 2026-12-15). Figures use the shared lib/target-display rules (achievement rounded
 * down, target up, exact once met; full Indian grouping — never the chart-only compact K/L/Cr).
 *
 * Reads initial filter state from the URL query, so drilling down preserves the filters. Uses
 * useSearchParams → the page must render this inside a <Suspense> boundary.
 */

import React, { useState, useEffect, useMemo, useCallback } from 'react';
import Link, { LinkPendingHint } from '@/components/navigation/no-prefetch-link';
import { useRouter, useSearchParams, usePathname } from 'next/navigation';
import { ArrowLeft, Users, MapPin, FileCheck, AlertTriangle, TrendingUp, ChevronRight } from 'lucide-react';
import { Card, CardContent } from '@/components/ui/card';
import { Spinner } from '@/components/ui/spinner';
import {
  fetchTeamView,
  teamFilterQuery,
  OVERVIEW_KPI,
  type TeamViewResponse,
  type TeamViewMember,
  type OverviewMember,
  type OverviewResponse,
  type TeamScoreStatus,
  noScoreText,
  sortTeamMembers,
  teamSortOptions,
  isTeamSortOffered,
  overviewBadge,
  salesBadgeLabel,
  type TeamBadgeBasis,
  parseTeamSort,
  anyMemberHasTarget,
  excludedNote,
  excludedFromMoney,
  SALES_TARGET_POPULATION,
  type TeamSort,
  type TeamMoney,
  type MoneyKpi,
} from '@/lib/sales-team';
import { isInrUnit } from '@/lib/format-inr';
import { useOutletTypeLabels } from '@/lib/platform/use-outlet-type-labels';
import { displayPct, fmtAchievedWithUnit, fmtTargetWithUnit, formatPairLine, fmtSoFar, hasDisplayedAmount, targetStatus } from '@/lib/target-display';

/* ─── Filter pill (shared select styling) ─────────────────────────────────────── */

function Pill({
  value, onChange, active, children, ariaLabel,
}: { value: string; onChange: (v: string) => void; active: boolean; children: React.ReactNode; ariaLabel?: string }) {
  return (
    <div className="relative shrink-0">
      <select
        aria-label={ariaLabel}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className={`appearance-none text-[11px] font-semibold border rounded-full pl-2.5 pr-6 py-1.5 bg-white focus:outline-none transition-colors cursor-pointer ${
          active ? 'border-[var(--brand-primary)] text-[var(--brand-primary)]' : 'border-gray-200 text-gray-600 focus:border-[var(--brand-primary)]'
        }`}
      >
        {children}
      </select>
      <svg className={`pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 h-2.5 w-2.5 ${active ? 'text-[var(--brand-primary)]' : 'text-gray-400'}`} viewBox="0 0 10 6" fill="none" xmlns="http://www.w3.org/2000/svg">
        <path d="M1 1l4 4 4-4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </div>
  );
}

/* ─── Achievement badge ───────────────────────────────────────────────────────── */

function pctClasses(pct: number): string {
  if (pct >= 100) return 'text-emerald-600 bg-emerald-50';
  if (pct >= 80) return 'text-amber-600 bg-amber-50';
  if (pct >= 60) return 'text-orange-500 bg-orange-50';
  return 'text-red-600 bg-red-50';
}

/** Shared avatar + name + score badge header (both modes). */
function MemberHeader({
  name, pct, meta,
  status, salesLabel,
}: {
  name: string; pct: number | null; meta: string; status?: TeamScoreStatus;
  /** ₹-line badge only (flag ON): its accessible name/title; also adds the small visible "₹" prefix. */
  salesLabel?: string;
}) {
  return (
    <div className="flex items-center gap-3 min-w-0">
      <div className="w-10 h-10 rounded-full bg-[var(--brand-primary)]/10 flex items-center justify-center shrink-0">
        <span className="text-[var(--brand-primary)] font-bold text-sm">
          {name.split(' ').map((w) => w[0]).join('').slice(0, 2).toUpperCase()}
        </span>
      </div>
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2 flex-wrap">
          <p className="text-sm font-semibold text-gray-900 truncate">{name}</p>
          {salesLabel !== undefined ? (
            // ₹-line badge (flag ON): a tiny "₹" so it reads differently from the KPI-% chips (not before "No sales yet").
            <span
              role="img"
              aria-label={salesLabel}
              title={salesLabel}
              data-testid="team-sales-badge"
              className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-sm font-bold ${pct === null ? 'text-gray-400 bg-gray-100' : pctClasses(pct)}`}
            >
              {(pct !== null || status !== 'NO_DATA') && <span aria-hidden="true" className="text-[10px] font-semibold opacity-70 mr-0.5">₹</span>}
              {pct === null ? noScoreText(status) : `${pct}%`}
            </span>
          ) : (
            <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-sm font-bold ${pct === null ? 'text-gray-400 bg-gray-100' : pctClasses(pct)}`}>
              {pct === null ? noScoreText(status) : `${pct}%`}
            </span>
          )}
        </div>
        <p className="text-xs text-gray-500 truncate">{meta}</p>
      </div>
    </div>
  );
}

/** "N outlets · T team · K KYC" meta line (both modes). */
function MemberMeta({
  outlets, teamSize, kycPending, achieved, noSales = false,
}: { outlets: number; teamSize: number; kycPending: number; achieved?: { hit: number; of: number }; noSales?: boolean }) {
  return (
    <div className="flex items-center gap-3 mt-1.5 flex-wrap">
      {/* Targets but no achievement imported → neutral "No sales yet", never "0/N hit" (round-6 #6). */}
      {noSales && <span className="text-[10px] text-gray-400" data-testid="team-member-no-sales">No sales yet</span>}
      {achieved && (
        <span className="text-[10px] text-gray-500">{achieved.hit} of {achieved.of} outlets at target</span>
      )}
      {outlets > 0 && (
        <span className="flex items-center gap-1 text-[10px] text-gray-500"><MapPin className="h-3 w-3" /> {outlets} outlets</span>
      )}
      {teamSize > 0 && (
        <span className="flex items-center gap-1 text-[10px] text-gray-500"><Users className="h-3 w-3" /> {teamSize} team</span>
      )}
      {kycPending > 0 && (
        <span className="flex items-center gap-1 text-[10px] text-amber-600"><AlertTriangle className="h-3 w-3" /> {kycPending} KYC</span>
      )}
    </div>
  );
}

/* ─── Money line (absolute achieved / target / to go + thin bar) ─────────────────── */

/** "3 of 10 outlets at target" (the counts behind the card %) · "10 outlets with a target" when no sales yet. */
export function outletsAtTargetText(money: TeamMoney | null | undefined): string | null {
  if (!money || money.outletsWithTarget === undefined || !(money.outletsWithTarget > 0)) return null;
  const n = money.outletsWithTarget;
  if (money.outletsAtTarget === null || money.outletsAtTarget === undefined) return `${n} ${n === 1 ? 'outlet' : 'outlets'} with a target`;
  return `${money.outletsAtTarget} of ${n} ${n === 1 ? 'outlet' : 'outlets'} at target`;
}

/** The display unit of a money KPI: an OUTLET_COUNT roll-up counts outlets (never ₹), like the dashboard card. */
export function moneyUnit(kpi: { unit?: string; rollup?: string }): string {
  return kpi.rollup === 'OUTLET_COUNT' ? 'outlets' : kpi.unit ?? '';
}

/**
 * The money line for one KPI pair (owner 2026-12-15, platform-wide):
 *   "<KPI>: 3 of 10 outlets at target"            (optional — the counts behind the KPI %)
 *   "₹40,000 of ₹1,00,000 sales · ₹60,000 to go"   (or "· ✓ Achieved …")
 *   [thin progress bar]
 * Both lines count the SAME KYC-approved, active outlets. Rules:
 *   • No target → no pair/bar (never a fabricated ₹0) — but targets on excluded outlets are still stated.
 *   • ₹ met while some targeted outlets are short → "✓ <KPI> met · N outlets still short" (not a plain ✓).
 *   • No sales imported → the strip says "No sales yet · target ₹X"; a CARD says only "Target ₹X" because its
 *     % chip already says "No sales yet" (stated once per card).
 *   • OUTLET_COUNT roll-up KPIs read in outlets ("3 of 10 outlets · 7 outlets to go"), never summed amounts.
 *   • Sales (or net returns, negative) at outlets with no target are stated apart, never folded in or dropped.
 */
export function MoneyLine({
  money, kpi, testId, size = 'card', outletsPrefix, statesNoData = true,
}: {
  money: TeamMoney | null | undefined; kpi: MoneyKpi; testId: string; size?: 'card' | 'strip';
  /** Render the outlets-at-target line; the string is its prefix ("Total" → "Total: 3 of 10 …", "" → none). */
  outletsPrefix?: string;
  /** false on a card whose % chip already says "No sales yet". */
  statesNoData?: boolean;
}) {
  if (!money) return null;
  const text = size === 'strip' ? 'text-xs' : 'text-[11px]';
  const excluded = excludedNote(excludedFromMoney(money), kpi);
  const excludedLine = excluded && (
    <p className="text-[10px] text-amber-700 leading-tight mt-0.5" data-testid={`${testId}-excluded`}>{excluded}</p>
  );
  if (money.target === null || !(money.target > 0)) {
    return excludedLine ? <div className="mt-1.5" data-testid={testId} data-status="none">{excludedLine}</div> : null;
  }
  const isCount = kpi.rollup === 'OUTLET_COUNT';
  const unit = moneyUnit(kpi);
  // "sales" names the ₹ figure (owner wording); a non-₹ unit already names itself ("4 of 10 Lines").
  const pairText = formatPairLine(money.achieved, money.target, unit, ' of ')
    + (money.achieved !== null && isInrUnit(unit) ? ' sales' : '');
  const pair = money.achieved === null && !statesNoData ? `Target ${fmtTargetWithUnit(money.target, unit)}` : pairText;
  // The outlets line repeats an OUTLET_COUNT pair, so it's only shown for amount KPIs.
  const outletsText = outletsPrefix !== undefined && !isCount ? outletsAtTargetText(money) : null;
  const st = targetStatus(money.target, money.achieved, unit);
  const short = money.outletsWithTarget !== undefined && money.outletsAtTarget !== null && money.outletsAtTarget !== undefined
    ? Math.max(0, money.outletsWithTarget - money.outletsAtTarget) : 0;
  const metButShort = st.kind === 'achieved' && short > 0 && !isCount;
  const tail = metButShort
    ? ` · ✓ ${kpi.label} met · ${short} ${short === 1 ? 'outlet' : 'outlets'} still short`
    : st.kind === 'short' || st.kind === 'achieved' ? ` · ${st.label}` : '';
  const pct = money.achieved === null ? 0 : displayPct(money.achieved, money.target);
  const met = st.kind === 'achieved' && !metButShort;
  const untargetedShown = !isCount && hasDisplayedAmount(Math.abs(money.untargeted), unit);
  return (
    <div className="mt-1.5" data-testid={testId} data-status={metButShort ? 'metButShort' : st.kind}>
      {outletsText && (
        <p className={`${text} leading-snug text-gray-500`} data-testid={`${testId}-outlets`}>
          {outletsPrefix ? `${outletsPrefix}: ` : ''}{outletsText}
        </p>
      )}
      <p className={`${text} leading-snug ${met ? 'text-emerald-700' : 'text-gray-700'}`}>
        <span className="font-semibold">{pair}</span>
        <span className={met ? 'font-semibold' : metButShort ? 'text-amber-700' : 'text-gray-500'}>{tail}</span>
      </p>
      {money.achieved !== null && (
        <div
          role="progressbar"
          aria-label={`${kpi.label}: ${pair}${tail}`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.min(100, pct)}
          className="mt-1 h-1 w-full rounded-full bg-gray-100 overflow-hidden"
        >
          <div
            className={`h-full rounded-full ${met ? 'bg-emerald-500' : 'bg-[var(--brand-primary)]'}`}
            style={{ width: `${Math.min(100, pct)}%` }}
          />
        </div>
      )}
      {untargetedShown && (
        <p className="text-[10px] text-gray-400 leading-tight mt-0.5" data-testid={`${testId}-untargeted`}>
          {money.untargeted > 0 ? '+' : ''}{fmtAchievedWithUnit(money.untargeted, unit)}{money.untargeted < 0 ? ' (returns)' : ''} at outlets with no target
        </p>
      )}
      {excludedLine}
    </div>
  );
}

/**
 * A KPI pair with NO counted target: "₹X so far · no target set" — but never "no target set" when targets
 * exist on outlets that aren't KYC-approved + active (those are stated instead). Nothing at all → nothing.
 */
function NoTargetLine({ money, kpi, testId }: { money: TeamMoney; kpi: MoneyKpi; testId: string }) {
  const excluded = excludedNote(excludedFromMoney(money), kpi);
  const soFar = money.achieved !== null ? fmtSoFar(money.achieved, moneyUnit(kpi)) : null;
  if (!soFar && !excluded) return null;
  // "no target set" only when NO target exists anywhere — never while targets sit on excluded outlets.
  const targetsExcluded = (money.excludedOutlets ?? 0) > 0;
  return (
    <div className="mt-0.5" data-testid={`${testId}-no-target`}>
      {soFar && <p className="text-[11px] text-gray-700">{soFar}{targetsExcluded ? '' : ' · no target set'}</p>}
      {excluded && <p className="text-[10px] text-amber-700 leading-tight mt-0.5" data-testid={`${testId}-excluded`}>{excluded}</p>}
    </div>
  );
}

/* ─── SINGLE mode: compact row (today's layout) ─────────────────────────────────── */

function MemberRow({ m, href, moneyKpi }: { m: TeamViewMember; href: string; moneyKpi: MoneyKpi | null }) {
  const meta = [m.roleLabel, m.employeeCode, m.mobile].filter(Boolean).join(' · ');
  return (
    <Link href={href} className="relative flex items-center gap-3 py-3.5 px-3 hover:bg-gray-50 transition-colors active:scale-[0.99]">
      <LinkPendingHint />
      <div className="flex-1 min-w-0">
        <MemberHeader name={m.name} pct={m.achievedPct} meta={meta} status={m.achievedStatus} />
        {moneyKpi && <MoneyLine money={m.total} kpi={moneyKpi} testId={`team-money-${m.id}`} statesNoData={false} />}
        <MemberMeta
          outlets={m.outlets}
          teamSize={m.teamSize}
          kycPending={m.kycPending}
          achieved={m.achievedPct !== null && m.outletsAchieved !== null ? { hit: m.outletsAchieved, of: m.outletsWithTarget } : undefined}
          // Stated once (round-9 #7): when the header badge already says "No sales yet", the meta line doesn't.
          noSales={m.outletsWithTarget > 0 && m.outletsAchieved === null && m.achievedStatus !== 'NO_DATA'}
        />
      </div>
      <ChevronRight className="h-4 w-4 text-gray-300 shrink-0" />
    </Link>
  );
}

/* ─── OVERVIEW mode: expanded card with an all-KPI grid ─────────────────────────── */

function MemberCard({
  m, href, kpis, moneyKpi, badgeBasis, badgeKpiLabel,
}: {
  m: OverviewMember; href: string; kpis: OverviewResponse['kpis']; moneyKpi: MoneyKpi | null; badgeBasis?: TeamBadgeBasis;
  /** Names the ₹ KPI in the badge's label when it isn't the tenant's usual primary (OTHER_RUPEE_KPI). */
  badgeKpiLabel?: string;
}) {
  const meta = [m.roleLabel, m.employeeCode, m.mobile].filter(Boolean).join(' · ');
  // Badge: the server's ₹-line % (badgeBasis SALES_VS_TARGET, tenant flag) or today's KPI-average score.
  const badge = overviewBadge(m, badgeBasis);
  const salesLabel = badgeBasis === 'SALES_VS_TARGET' ? salesBadgeLabel(badge.pct, badge.status, badgeKpiLabel) : undefined;
  return (
    <Link href={href} className="relative block rounded-xl border border-gray-100 bg-white p-3 hover:bg-gray-50 transition-colors active:scale-[0.99]">
      <LinkPendingHint />
      <div className="flex items-center gap-3">
        <div className="flex-1 min-w-0">
          <MemberHeader name={m.name} pct={badge.pct} meta={meta} status={badge.status} salesLabel={salesLabel} />
        </div>
        <ChevronRight className="h-4 w-4 text-gray-300 shrink-0" />
      </div>
      {moneyKpi && <MoneyLine money={m.total} kpi={moneyKpi} testId={`team-money-${m.id}`} outletsPrefix={moneyKpi.label} statesNoData={false} />}

      {kpis.length > 0 && (
        <div className="grid grid-cols-2 gap-1.5 mt-3">
          {kpis.map((k) => {
            const pct = m.kpiPercents[k.code] ?? null;
            return (
              <div key={k.code} className="flex items-center justify-between gap-2 rounded-lg bg-gray-50 px-2.5 py-1.5">
                <span className="text-[11px] text-gray-600 truncate">{k.label}</span>
                <span className={`shrink-0 text-xs font-bold px-2 py-0.5 rounded-full ${pct === null ? 'text-gray-400 bg-gray-100' : pctClasses(pct)}`} data-testid={`team-kpi-chip-${m.id}-${k.code}`}>
                  {pct === null ? noScoreText(m.kpiStatuses?.[k.code]) : `${pct}%`}
                </span>
              </div>
            );
          })}
        </div>
      )}

      <MemberMeta outlets={m.outlets} teamSize={m.teamSize} kycPending={m.kycPending} />
    </Link>
  );
}

/* ─── Screen ──────────────────────────────────────────────────────────────────── */

export function TeamViewScreen({ memberId }: { memberId?: string }) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  // Per-tenant outlet-type display names (e.g. Bajaj SSS→"RLP", WHOLESALER→"BSC"). Empty map for a
  // tenant with no overrides ⇒ the API's global name is shown unchanged (Deoleo byte-identical).
  const { label: outletTypeLabel } = useOutletTypeLabels();

  const [outletType, setOutletType] = useState<string>(() => searchParams.get('outletType') ?? 'ALL');
  const [program, setProgram] = useState<string>(() => searchParams.get('program') ?? 'ALL');
  // Default KPI selection is OVERVIEW when none is in the URL.
  const [kpi, setKpi] = useState<string>(() => searchParams.get('kpi') || OVERVIEW_KPI);
  // Sort (2026-12-15): persisted in the URL like the filters (survives drill-down + Back); the default keeps
  // today's server order (lowest score / % first).
  const [sort, setSort] = useState<TeamSort>(() => parseTeamSort(searchParams.get('sort')));
  const [data, setData] = useState<TeamViewResponse | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    fetchTeamView({ memberId, outletType, program, kpi })
      .then((r) => { if (!cancelled) setData(r.success ? r.data : null); })
      .catch(() => { if (!cancelled) setData(null); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [memberId, outletType, program, kpi]);

  // ₹-line badge basis (OVERVIEW, tenant flag) — absent for every other tenant / mode → today's behaviour.
  const badgeBasis: TeamBadgeBasis | undefined = data?.mode === 'OVERVIEW' ? data.badgeBasis : undefined;
  // The sort carried in the URL + drill-down links: a sort this view doesn't offer (a HIGHEST_PCT carried into a
  // single-KPI view) is dropped. Offered sorts are carried as before (so links are unchanged for every other case).
  const linkSort: TeamSort = data && !isTeamSortOffered(sort, data.mode, badgeBasis) ? 'LOWEST_PCT' : sort;

  // Keep the current URL in sync with the active filters, so refresh / browser-back preserve them.
  const syncUrl = useCallback((next: { outletType?: string; program?: string; kpi?: string; sort?: TeamSort }) => {
    const q = teamFilterQuery({ outletType, program, kpi, sort: linkSort, ...next });
    router.replace(`${pathname}${q}`, { scroll: false });
  }, [router, pathname, outletType, program, kpi, linkSort]);

  const filterSuffix = teamFilterQuery({ outletType, program, kpi, sort: linkSort });
  const kpiActive = kpi !== OVERVIEW_KPI && kpi !== '';
  const anyFilter = (outletType !== 'ALL') || (program !== 'ALL') || kpiActive;

  const summaryCards = useMemo(() => {
    const s = data?.summary;
    // Label follows the SELECTED view (overview unless a specific KPI is chosen) so it doesn't
    // flash "Avg Target" before data loads; the value stays guarded by the loaded data.mode.
    // A null % renders "—" at the tile's normal size + a small caption naming why ("No sales yet") — the full
    // phrase at text-base wrapped onto three lines in a quarter-width tile at 375 px (owner 2026-12-16).
    const pctTile = (pct: number | null, status: TeamScoreStatus | undefined) =>
      pct !== null ? { value: `${pct}%` } : { value: '—', caption: status === 'NO_DATA' ? noScoreText(status) : undefined };
    // Flag ON (badgeBasis SALES_VS_TARGET): the tile is the TEAM's ₹ sales ÷ ₹ target (server, = the team strip's pair),
    // consistent with the member badges; otherwise today's "Avg Score" (average of the members' KPI averages).
    const salesTile = data?.mode === 'OVERVIEW' && data.badgeBasis === 'SALES_VS_TARGET';
    // `key` = the stable test id; the three KYC tiles + Avg Score/Avg Target keep their established ids.
    type Fourth = { key: string; label: string; value: string; caption?: string; fullLabel?: string };
    const fourth: Fourth = !kpiActive
      ? salesTile && data?.mode === 'OVERVIEW'
        ? {
            // Short visible label (fits a quarter-width tile at 375 px); the full name is the aria-label + title,
            // naming the ₹ KPI when this filter uses a different one than the tenant's usual primary.
            key: 'team-achievement', label: '₹ achieved',
            fullLabel: `Team achievement (₹ sales vs target)${data.badgeFallback === 'OTHER_RUPEE_KPI' && data.moneyKpi ? ` — ${data.moneyKpi.label}` : ''}`,
            ...pctTile(data.summary.salesPct ?? null, data.summary.salesPctStatus ?? 'NO_TARGET'),
          }
        : { key: 'Avg Score', label: 'Avg Score', ...(data && data.mode === 'OVERVIEW'
          ? pctTile(data.summary.avgScore, data.summary.avgScoreStatus) : { value: '—' }) }
      : { key: 'Avg Target', label: 'Avg Target', ...(data && data.mode === 'SINGLE'
          ? pctTile(data.summary.avgTargetPct, data.summary.avgTargetStatus) : { value: '—' }) };
    const cards: { key: string; label: string; fullLabel?: string; value: string; caption?: string; icon: typeof MapPin; color: string }[] = [
      { key: 'Outlets', label: 'Outlets', value: s ? String(s.outlets) : '—', icon: MapPin, color: 'text-gray-600' },
      { key: 'KYC Done', label: 'KYC Done', value: s ? String(s.kycDone) : '—', icon: FileCheck, color: 'text-emerald-600' },
      { key: 'KYC Pending', label: 'KYC Pending', value: s ? String(s.kycPending) : '—', icon: AlertTriangle, color: 'text-amber-600' },
      { key: fourth.key, label: fourth.label, fullLabel: fourth.fullLabel, value: fourth.value, caption: fourth.caption, icon: TrendingUp, color: 'text-[var(--brand-primary)]' },
    ];
    return cards;
  }, [data, kpiActive]);

  const heading = memberId ? (data?.member?.name ?? 'Team') : 'My Team';
  const subheading = memberId && data?.member ? `${data.member.roleLabel}'s team` : '';

  // KPI options: Overview FIRST, then the individual KPIs (guard against a duplicate OVERVIEW).
  const kpiOptions = (data?.filterOptions.kpis ?? []).filter((k) => k.code !== OVERVIEW_KPI);

  const moneyKpi: MoneyKpi | null = data?.moneyKpi ?? null;
  // The endpoint returns EVERY direct report (no pagination) → sorting the loaded list covers the whole team.
  // The money sorts only mean something when a member has a target for the money KPI → otherwise the control
  // is hidden and the server order is used (a stale `sort=` in the URL is ignored, not applied).
  const sortable = !!moneyKpi && !!data && anyMemberHasTarget(data.members);
  // A sort not offered in this view (e.g. a carried-over HIGHEST_PCT in a single-KPI view) → the default.
  const effectiveSort: TeamSort = sortable && data && isTeamSortOffered(sort, data.mode, badgeBasis) ? sort : 'LOWEST_PCT';
  const overviewMembers = data?.mode === 'OVERVIEW'
    ? sortTeamMembers(data.members, effectiveSort, (m) => overviewBadge(m, badgeBasis).pct) : [];
  const singleMembers = data?.mode === 'SINGLE' ? sortTeamMembers(data.members, effectiveSort) : [];
  const teamTotal = data?.summary.total ?? null;
  // Per-KPI team breakdown (OVERVIEW): every real KPI with a target or sales; VISIBILITY has no amounts.
  const kpiBreakdown = data?.mode === 'OVERVIEW' && data.summary.kpiValues
    ? data.kpis
        .filter((k) => k.code !== 'VISIBILITY')
        .map((k) => ({ k, v: data.summary.kpiValues![k.code] }))
        .filter((x): x is { k: typeof x.k; v: TeamMoney } =>
          !!x.v && ((x.v.target ?? 0) > 0 || x.v.achieved !== null
            || (x.v.excludedOutlets ?? 0) > 0 || (x.v.excludedSalesOutlets ?? 0) > 0))
    : [];

  const memberHref = (m: { id: string; teamSize: number }) =>
    m.teamSize > 0
      ? `/sales/team/${m.id}${filterSuffix}`
      : `/sales/team/${m.id}/outlets${filterSuffix}`;

  return (
    <div className="space-y-4 fade-in">
      {memberId && (
        <button onClick={() => router.back()} className="flex items-center gap-1.5 text-sm text-gray-500 hover:text-gray-800 transition-colors">
          <ArrowLeft className="h-4 w-4" /> Back
        </button>
      )}

      <div>
        <h1 className="text-xl font-bold text-gray-900">{heading}</h1>
        {subheading && <p className="text-sm text-gray-500">{subheading}</p>}
      </div>

      {/* Filters — topmost */}
      {data && (
        <div className="flex items-center gap-1.5 overflow-x-auto" style={{ scrollbarWidth: 'none' }}>
          <Pill value={outletType} onChange={(v) => { setOutletType(v); syncUrl({ outletType: v }); }} active={outletType !== 'ALL'}>
            <option value="ALL">All outlet types</option>
            {data.filterOptions.outletTypes.map((t) => <option key={t.code} value={t.code}>{outletTypeLabel(t.code, t.name)}</option>)}
          </Pill>
          <Pill value={program} onChange={(v) => { setProgram(v); syncUrl({ program: v }); }} active={program !== 'ALL'}>
            <option value="ALL">All programs</option>
            {data.filterOptions.programs.map((p) => <option key={p} value={p}>{p}</option>)}
          </Pill>
          <Pill value={kpi} onChange={(v) => { setKpi(v); syncUrl({ kpi: v }); }} active={kpiActive}>
            <option value={OVERVIEW_KPI}>Overview</option>
            {kpiOptions.map((k) => <option key={k.code} value={k.code}>{k.label}</option>)}
          </Pill>
        </div>
      )}

      {/* Sort — its own row so it is visible at 375 px without scrolling the filter strip. */}
      {data && sortable && (
        <div className="flex items-center gap-2" data-testid="team-sort-row">
          <span className="text-[11px] text-gray-500 shrink-0">Sort</span>
          <Pill
            ariaLabel="Sort team members"
            value={effectiveSort}
            onChange={(v) => { const next = parseTeamSort(v); setSort(next); syncUrl({ sort: next }); }}
            active={effectiveSort !== 'LOWEST_PCT'}
          >
            {teamSortOptions(data.mode, badgeBasis).map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
          </Pill>
        </div>
      )}

      {/* Summary cards (filtered) */}
      <div className="grid grid-cols-4 gap-2">
        {summaryCards.map((c) => (
          <div
            key={c.key}
            className="min-w-0 bg-white rounded-xl border border-gray-100 p-3 flex flex-col items-center gap-1"
            data-testid={`team-tile-${c.key}`}
            // Only the ₹-achievement tile (flag ON) carries a full name; every other tile renders as before.
            role={c.fullLabel ? 'group' : undefined}
            aria-label={c.fullLabel ? `${c.fullLabel}: ${c.value}` : undefined}
            title={c.fullLabel}
          >
            <c.icon className={`h-4 w-4 ${c.color}`} />
            <p className={`text-base font-bold whitespace-nowrap ${c.value === '—' ? 'text-gray-400' : c.color}`} data-testid="team-tile-value">{c.value}</p>
            {c.caption && <p className="text-[9px] text-gray-400 text-center leading-tight -mt-1" data-testid="team-tile-caption">{c.caption}</p>}
            <p className="text-[9px] text-gray-400 text-center leading-tight">{c.label}</p>
          </div>
        ))}
      </div>

      {/* Team total for the money KPI — server-aggregated over the UNIQUE KYC-approved, active outlets in scope
          (never a sum of the member rows, which can overlap). No target → a neutral "so far" figure, a note
          about excluded targets, or nothing. */}
      {data && moneyKpi && teamTotal && (teamTotal.target !== null && teamTotal.target > 0
        || teamTotal.achieved !== null || (teamTotal.excludedOutlets ?? 0) > 0 || (teamTotal.excludedSalesOutlets ?? 0) > 0) && (
        <div className="bg-white rounded-xl border border-gray-100 px-3 py-2.5" data-testid="team-total-strip">
          <p className="text-[10px] font-semibold uppercase tracking-wide text-gray-400">Team {moneyKpi.label} · {SALES_TARGET_POPULATION}</p>
          {teamTotal.target !== null && teamTotal.target > 0
            ? <MoneyLine money={teamTotal} kpi={moneyKpi} testId="team-total" size="strip" outletsPrefix="" />
            : <NoTargetLine money={teamTotal} kpi={moneyKpi} testId="team-total" />}
          <p className="text-[10px] text-gray-400 leading-tight mt-1" data-testid="team-total-hint">
            Each outlet counts once, including outlets held by {memberId ? 'this manager' : 'you'} — so this can differ from adding up the cards below.
          </p>
        </div>
      )}

      {/* Per-KPI team totals (achieved / target / to go in each KPI's unit) — open on a drill-down. */}
      {kpiBreakdown.length > 0 && (
        <details className="bg-white rounded-xl border border-gray-100 px-3 py-2" open={!!memberId} data-testid="team-kpi-breakdown">
          <summary className="text-[11px] font-semibold text-gray-600 cursor-pointer select-none">
            {memberId ? `Team KPIs · ${SALES_TARGET_POPULATION}` : `All KPIs · team totals · ${SALES_TARGET_POPULATION}`}
          </summary>
          <ul className="mt-1.5 divide-y divide-gray-50">
            {kpiBreakdown.map(({ k, v }) => {
              const kk: MoneyKpi = { code: k.code, label: k.label, unit: k.unit ?? '', rollup: k.rollup };
              return (
                <li key={k.code} className="py-1.5" data-testid={`team-kpi-total-${k.code}`}>
                  <p className="text-[11px] text-gray-500">{k.label}</p>
                  {v.target !== null && v.target > 0
                    ? <MoneyLine money={v} kpi={kk} testId={`team-kpi-money-${k.code}`} outletsPrefix="" />
                    : <NoTargetLine money={v} kpi={kk} testId={`team-kpi-money-${k.code}`} />}
                </li>
              );
            })}
          </ul>
        </details>
      )}

      {/* Member list */}
      {loading && !data ? (
        <div className="flex items-center justify-center min-h-40"><Spinner size="lg" /></div>
      ) : !data || data.members.length === 0 ? (
        <Card>
          <CardContent className="px-0 py-0">
            <p className="text-sm text-gray-400 text-center py-8">
              {anyFilter ? 'No team members match the selected filters' : 'No team members found'}
            </p>
          </CardContent>
        </Card>
      ) : data.mode === 'OVERVIEW' ? (
        // OVERVIEW — expanded per-member cards with the all-KPI grid.
        <div className="space-y-2.5">
          {/* Flag ON but this filter has no ₹ line → the badge falls back to the KPI average: said, never silent. */}
          {data.badgeFallback === 'KPI_AVERAGE' && (
            <p className="text-[11px] text-amber-700 bg-amber-50 rounded-lg px-2.5 py-1.5" role="note" data-testid="team-badge-fallback-note">
              Badge shows KPI average — no ₹ target for this filter
            </p>
          )}
          {overviewMembers.map((m) => (
            <MemberCard
              key={m.id} m={m} kpis={data.kpis} href={memberHref(m)} moneyKpi={moneyKpi} badgeBasis={badgeBasis}
              badgeKpiLabel={data.badgeFallback === 'OTHER_RUPEE_KPI' ? moneyKpi?.label : undefined}
            />
          ))}
        </div>
      ) : (
        // SINGLE — the compact league-table rows (today's layout).
        <Card>
          <CardContent className="px-0 py-0">
            <div className="divide-y divide-gray-50">
              {singleMembers.map((m) => (
                <MemberRow key={m.id} m={m} href={memberHref(m)} moneyKpi={moneyKpi} />
              ))}
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
