/**
 * sales-team.ts — typed client for the redesigned Team view (GET /api/sales/team-view).
 *
 * Returns, for the caller (or a drilled-into `memberId`), the filtered team summary + each
 * direct report, in ONE of two shapes keyed by `mode`:
 *   • OVERVIEW (default — kpi='OVERVIEW' or empty): every member scored across ALL KPIs
 *     (an all-KPI grid + an overall `score`), summary carries `avgScore`.
 *   • SINGLE (a specific KPI code): each member scored by that one KPI's
 *     "outlets achieved ÷ outlets with a target" (`achievedPct`), summary carries `avgTargetPct`.
 * Plus the filter option lists. See SalesService.getTeamView.
 */

import { api, type ApiResponse } from '@/lib/api-client';
import { isTargetMet, fmtTargetWithUnit, fmtAchievedWithUnit } from '@/lib/target-display';

/** The population every sales target-vs-achievement surface counts (owner 2026-12-15) — shown on each card. */
export const SALES_TARGET_POPULATION = 'KYC-approved, active outlets';

/** Trend-type views add this: history is recomputed with each outlet's CURRENT status (owner may revisit). */
export const SALES_TARGET_POPULATION_TREND_NOTE = "based on each outlet's current KYC/active status";

/** What a population leaves out, for one KPI (all optional so older payloads read as "nothing excluded"). */
export interface ExcludedInfo {
  /** Σ target (> 0) on excluded outlets — for an OUTLET_COUNT KPI, the outlet count. */
  target?: number;
  /** Outlets with a target. */
  outlets?: number;
  /** Σ non-zero sales (negative = net returns) on excluded outlets — amount KPIs only. */
  sales?: number;
  salesOutlets?: number;
  /** { reason: outlet count } — "KYC not approved", "owner account inactive", "outlet inactive", … */
  reasons?: Record<string, number>;
}

/** Adapter: the team-view / trade-comparison `excluded*` fields → ExcludedInfo. */
export function excludedFromMoney(m: {
  excludedTarget?: number; excludedOutlets?: number; excludedSales?: number; excludedSalesOutlets?: number;
  excludedReasons?: Record<string, number>;
} | null | undefined): ExcludedInfo {
  return {
    target: m?.excludedTarget, outlets: m?.excludedOutlets, sales: m?.excludedSales,
    salesOutlets: m?.excludedSalesOutlets, reasons: m?.excludedReasons,
  };
}

/**
 * ONE compact line for what the "KYC-approved, active outlets" population leaves out (owner 2026-12-15 — never a
 * silent drop of a target OR of sales), grouped by reason with counts (never per outlet):
 *   "Not counted: ₹50,000 target + ₹500 sales at 3 outlets — KYC not approved (2), outlet inactive (1)"
 *   OUTLET_COUNT KPI → "Not counted: 3 outlets with a target — KYC not approved (3)"
 * Generic fallback reason when the payload has none: "not KYC-approved and active". Nothing excluded → null.
 */
export function excludedNote(ex: ExcludedInfo | null | undefined, kpi: { unit?: string | null; rollup?: string | null }): string | null {
  if (!ex) return null;
  const isCount = kpi.rollup === 'OUTLET_COUNT';
  const tgtOutlets = ex.outlets ?? 0;
  const hasTarget = tgtOutlets > 0 && (ex.target ?? 0) > 0;
  const hasSales = !isCount && (ex.salesOutlets ?? 0) > 0 && (ex.sales ?? 0) !== 0
    && fmtAchievedWithUnit(ex.sales ?? 0, kpi.unit) !== fmtAchievedWithUnit(0, kpi.unit);
  if (!hasTarget && !hasSales) return null;
  const reasons = Object.entries(ex.reasons ?? {}).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const total = reasons.reduce((s, [, n]) => s + n, 0) || Math.max(tgtOutlets, ex.salesOutlets ?? 0);
  const why = reasons.length ? reasons.map(([r, n]) => `${r} (${n})`).join(', ') : 'not KYC-approved and active';
  const outletsWord = (n: number) => `${n} ${n === 1 ? 'outlet' : 'outlets'}`;
  if (isCount) return `Not counted: ${outletsWord(tgtOutlets)} with a target — ${why}`;
  const parts: string[] = [];
  if (hasTarget) parts.push(`${fmtTargetWithUnit(ex.target ?? 0, kpi.unit)} target`);
  if (hasSales) parts.push(`${fmtAchievedWithUnit(ex.sales ?? 0, kpi.unit)} sales`);
  return `Not counted: ${parts.join(' + ')} at ${outletsWord(total)} — ${why}`;
}

/** Sentinel KPI value selecting the all-KPI OVERVIEW mode (the default). */
export const OVERVIEW_KPI = 'OVERVIEW';

/** Why a team-view % is null — NO_TARGET ("—") vs NO_DATA ("No sales yet"); OK when shown (round-9 #2). */
export type TeamScoreStatus = 'OK' | 'NO_TARGET' | 'NO_DATA';
/** The text for a null team-view %. */
export function noScoreText(status?: TeamScoreStatus): string {
  return status === 'NO_DATA' ? 'No sales yet' : '—';
}

export interface TeamViewKpi {
  code: string;
  label: string;
  /** KpiDef unit (INR / Lines / cases …) — additive 2026-12-15; optional for older payloads. */
  unit?: string;
  /** OUTLET_COUNT → its money values are outlet counts (never summed amounts). */
  rollup?: 'SUM' | 'OUTLET_COUNT';
}

/**
 * Absolute achieved / target of one KPI over a member's (or the team's) whole subtree — the MONEY LINE
 * (owner-approved 2026-12-15). Read off the SAME server aggregate as the %, over the SAME outlets — KYC-APPROVED
 * AND ACTIVE outlets in scope only (owner 2026-12-15); see SalesService.teamMoneyOf.
 *   target null      → no outlet carries a target → render nothing (never a fabricated ₹0).
 *   achieved null    → no sales imported yet → "No sales yet".
 *   untargeted       → sales (negative = net returns) at outlets WITHOUT a target (never inside `achieved`; shown apart).
 *   excludedTarget   → target on outlets that are NOT KYC-approved + active (not counted, but always stated).
 */
export interface TeamMoney {
  achieved: number | null;
  target: number | null;
  untargeted: number;
  /** KYC-approved outlets with a target (> 0) for the KPI — the % denominator. Optional for older payloads. */
  outletsWithTarget?: number;
  /** Of those, how many hit it (null = no sales imported yet). */
  outletsAtTarget?: number | null;
  /** Target (₹ / units; outlet count for OUTLET_COUNT) on outlets that aren't KYC-approved + active. */
  excludedTarget?: number;
  excludedOutlets?: number;
  /** Non-zero sales at those outlets (amount KPIs) + the per-reason outlet counts. */
  excludedSales?: number;
  excludedSalesOutlets?: number;
  excludedReasons?: Record<string, number>;
}

/** The KPI the money line + team-total strip describe: OVERVIEW → the primary ("Total"); SINGLE → the selected KPI. */
export interface MoneyKpi {
  code: string;
  label: string;
  unit: string;
  rollup?: 'SUM' | 'OUTLET_COUNT';
}

export interface TeamFilterOptions {
  outletTypes: { code: string; name: string }[];
  programs: string[];
  kpis: TeamViewKpi[];
}

/* ─── OVERVIEW mode ─────────────────────────────────────────────────────────────── */

export interface OverviewMember {
  id: string;
  name: string;
  roleLabel: string;
  employeeCode: string;
  mobile: string;
  teamSize: number;
  outlets: number;
  kycDone: number;
  kycPending: number;
  /** Achievement % per KPI code; null = no targeted outlets for that KPI. */
  kpiPercents: Record<string, number | null>;
  /** Why a % is null (round-9 #2): NO_TARGET → "—", NO_DATA → "No sales yet". Optional for older payloads. */
  kpiStatuses?: Record<string, TeamScoreStatus>;
  /** Overall score across KPIs; null = nothing to score. */
  score: number | null;
  scoreStatus?: TeamScoreStatus;
  /** The money-line pair for `moneyKpi` (null = no primary KPI). */
  total?: TeamMoney | null;
}

export interface OverviewResponse {
  mode: 'OVERVIEW';
  member: { id: string; name: string; roleLabel: string } | null;
  /** Ordered KPI columns to render in each member's grid. */
  kpis: TeamViewKpi[];
  summary: {
    outlets: number; kycDone: number; kycPending: number; avgScore: number | null; avgScoreStatus?: TeamScoreStatus;
    /** TEAM totals over the root's UNIQUE outlets (not a sum of member rows — no double counting). */
    kpiValues?: Record<string, TeamMoney>;
    total?: TeamMoney | null;
  };
  members: OverviewMember[];
  filterOptions: TeamFilterOptions;
  moneyKpi?: MoneyKpi | null;
}

/* ─── SINGLE mode (today's shape) ───────────────────────────────────────────────── */

export interface TeamViewMember {
  id: string;
  name: string;
  employeeCode: string;
  mobile: string;
  role: string;
  roleLabel: string;
  teamSize: number;
  outlets: number;
  kycDone: number;
  kycPending: number;
  /** null = targets exist but no achievement was imported yet ("No sales yet"), not "0 met". */
  outletsAchieved: number | null;
  outletsWithTarget: number;
  /** % of (KYC-approved, filtered, with-a-target) outlets that hit the KPI target; null = no targeted outlets. */
  achievedPct: number | null;
  achievedStatus?: TeamScoreStatus;
  /** Money-line pair for the selected KPI (absent on the VISIBILITY pseudo-KPI). */
  total?: TeamMoney | null;
}

export interface SingleResponse {
  mode: 'SINGLE';
  member: { id: string; name: string; roleLabel: string; role: string; level: number } | null;
  summary: {
    outlets: number; kycDone: number; kycPending: number; avgTargetPct: number | null; avgTargetStatus?: TeamScoreStatus;
    total?: TeamMoney | null;
  };
  members: TeamViewMember[];
  filterOptions: TeamFilterOptions;
  kpiCode: string | null;
  moneyKpi?: MoneyKpi | null;
}

/** Discriminated union on `mode`. */
export type TeamViewResponse = OverviewResponse | SingleResponse;

export interface TeamViewParams {
  memberId?: string;
  outletType?: string;
  program?: string;
  kpi?: string;
}

export function fetchTeamView(params: TeamViewParams): Promise<ApiResponse<TeamViewResponse>> {
  const qs = new URLSearchParams();
  if (params.memberId) qs.set('memberId', params.memberId);
  if (params.outletType && params.outletType !== 'ALL') qs.set('outletType', params.outletType);
  if (params.program && params.program !== 'ALL') qs.set('program', params.program);
  // kpi is ALWAYS sent; empty/absent selects OVERVIEW (the default mode).
  qs.set('kpi', params.kpi && params.kpi !== '' ? params.kpi : OVERVIEW_KPI);
  const q = qs.toString();
  return api.get<TeamViewResponse>(`/api/sales/team-view${q ? `?${q}` : ''}`);
}

/** Read a `sort` query value; anything unknown → the default (server order). */
export function parseTeamSort(v: string | null | undefined): TeamSort {
  return v === 'MOST_TO_GO' || v === 'CLOSEST' ? v : 'LOWEST_PCT';
}

/**
 * Build the `?outletType=&program=&kpi=&sort=` suffix to carry the active filters (and the sort) across
 * drill-downs and Back. OVERVIEW / the default sort are omitted to keep URLs clean.
 */
export function teamFilterQuery(f: { outletType?: string; program?: string; kpi?: string; sort?: TeamSort }): string {
  const qs = new URLSearchParams();
  if (f.outletType && f.outletType !== 'ALL') qs.set('outletType', f.outletType);
  if (f.program && f.program !== 'ALL') qs.set('program', f.program);
  if (f.kpi && f.kpi !== OVERVIEW_KPI) qs.set('kpi', f.kpi);
  if (f.sort && f.sort !== 'LOWEST_PCT') qs.set('sort', f.sort);
  const q = qs.toString();
  return q ? `?${q}` : '';
}

/* ─── Sort (client-side: the endpoint returns EVERY direct report — no pagination) ─────────── */

/**
 * My-Team sort orders (owner-approved 2026-12-15). Persisted in the URL (`sort=`) so it survives a
 * drill-down + Back, like the other filters.
 *   LOWEST_PCT — the server's order (ascending; no-score last) — the DEFAULT, unchanged. In OVERVIEW that
 *                is the overall score = the average of all KPIs; in SINGLE it is the KPI's outlets-at-target %.
 *   MOST_TO_GO — biggest remaining gap first.
 *   CLOSEST    — smallest remaining gap first (nearest to converting).
 * Money orders group: short (by gap) → ₹ total met but some targeted outlets still short (server order) →
 * fully met (server order) → no target for the KPI (server order). A "met but outlets short" member is never
 * shown as done — it sits right after the short members, before the fully-met ones.
 */
export type TeamSort = 'LOWEST_PCT' | 'MOST_TO_GO' | 'CLOSEST';
export function teamSortOptions(mode: 'OVERVIEW' | 'SINGLE'): { value: TeamSort; label: string }[] {
  return [
    { value: 'LOWEST_PCT', label: mode === 'OVERVIEW' ? 'Lowest score (avg of all KPIs)' : 'Lowest % (outlets at target)' },
    { value: 'MOST_TO_GO', label: 'Most to go' },
    { value: 'CLOSEST', label: 'Closest to target' },
  ];
}

export type ToGo =
  | { kind: 'short'; gap: number }
  | { kind: 'metShort'; outletsShort: number }
  | { kind: 'met' }
  | { kind: 'none' };

/** short (gap = target − achieved; "no sales yet" = the whole target) · metShort · met · none (no target). */
export function toGoOf(m: TeamMoney | null | undefined): ToGo {
  const t = m?.target;
  if (!m || t === null || t === undefined || !(t > 0)) return { kind: 'none' };
  if (isTargetMet(m.achieved, t)) {
    const short = m.outletsWithTarget !== undefined && m.outletsAtTarget !== null && m.outletsAtTarget !== undefined
      ? m.outletsWithTarget - m.outletsAtTarget : 0;
    return short > 0 ? { kind: 'metShort', outletsShort: short } : { kind: 'met' };
  }
  return { kind: 'short', gap: Math.max(0, t - (m.achieved ?? 0)) };
}

/** True when at least one member has a target for the money KPI (else the money sorts are meaningless). */
export function anyMemberHasTarget(members: { total?: TeamMoney | null }[]): boolean {
  return members.some((m) => toGoOf(m.total).kind !== 'none');
}

export function sortTeamMembers<T extends { total?: TeamMoney | null }>(members: T[], sort: TeamSort): T[] {
  if (sort === 'LOWEST_PCT') return members;
  const rank = { short: 0, metShort: 1, met: 2, none: 3 } as const;
  return members
    .map((m, i) => ({ m, i, g: toGoOf(m.total) }))
    .sort((a, b) => {
      if (a.g.kind !== b.g.kind) return rank[a.g.kind] - rank[b.g.kind];
      if (a.g.kind === 'short' && b.g.kind === 'short' && a.g.gap !== b.g.gap) {
        return sort === 'MOST_TO_GO' ? b.g.gap - a.g.gap : a.g.gap - b.g.gap;
      }
      return a.i - b.i; // stable: the server order
    })
    .map((x) => x.m);
}
