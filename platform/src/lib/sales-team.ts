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
import { isTargetMet } from '@/lib/target-display';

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
}

/**
 * Absolute achieved / target of one KPI over a member's (or the team's) whole subtree — the MONEY LINE
 * (owner-approved 2026-12-15). Read off the SAME server aggregate as the %, over the SAME outlets — KYC-APPROVED
 * outlets in scope only (owner "Same outlets + label both"); see SalesService.teamMoneyOf.
 *   target null      → no outlet carries a target → render nothing (never a fabricated ₹0).
 *   achieved null    → no sales imported yet → "No sales yet".
 *   untargeted       → sales at outlets WITHOUT a target (never inside `achieved`; shown apart).
 */
export interface TeamMoney {
  achieved: number | null;
  target: number | null;
  untargeted: number;
  /** KYC-approved outlets with a target (> 0) for the KPI — the % denominator. Optional for older payloads. */
  outletsWithTarget?: number;
  /** Of those, how many hit it (null = no sales imported yet). */
  outletsAtTarget?: number | null;
}

/** The KPI the money line + team-total strip describe: OVERVIEW → the primary ("Total"); SINGLE → the selected KPI. */
export interface MoneyKpi {
  code: string;
  label: string;
  unit: string;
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
  /** Absolute achieved / target per KPI code (additive 2026-12-15). */
  kpiValues?: Record<string, TeamMoney>;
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

/**
 * Build the `?outletType=&program=&kpi=` suffix to carry the active filters across drill-downs.
 * OVERVIEW is the default mode, so it is omitted (an absent `kpi` means OVERVIEW) to keep URLs clean.
 */
export function teamFilterQuery(f: { outletType?: string; program?: string; kpi?: string }): string {
  const qs = new URLSearchParams();
  if (f.outletType && f.outletType !== 'ALL') qs.set('outletType', f.outletType);
  if (f.program && f.program !== 'ALL') qs.set('program', f.program);
  if (f.kpi && f.kpi !== OVERVIEW_KPI) qs.set('kpi', f.kpi);
  const q = qs.toString();
  return q ? `?${q}` : '';
}

/* ─── Sort (client-side: the endpoint returns EVERY direct report — no pagination) ─────────── */

/**
 * My-Team sort orders (owner-approved 2026-12-15). In-memory only, like the other filters.
 *   LOWEST_PCT — the server's order (ascending score / %, no-score last) — the DEFAULT, unchanged.
 *   MOST_TO_GO — biggest remaining gap first.
 *   CLOSEST    — smallest remaining gap first (nearest to converting).
 * In both money orders: short members first (by gap), then members who MET the target, then members
 * with NO target for the KPI — each of those two groups keeps the server order (stable).
 */
export type TeamSort = 'LOWEST_PCT' | 'MOST_TO_GO' | 'CLOSEST';
export const TEAM_SORTS: { value: TeamSort; label: string }[] = [
  { value: 'LOWEST_PCT', label: 'Sort: Lowest %' },
  { value: 'MOST_TO_GO', label: 'Sort: Most to go' },
  { value: 'CLOSEST', label: 'Sort: Closest to target' },
];

/** short (gap = target − achieved, "no sales yet" = the whole target) · met · none (no target). */
export function toGoOf(m: TeamMoney | null | undefined): { kind: 'short'; gap: number } | { kind: 'met' } | { kind: 'none' } {
  const t = m?.target;
  if (!m || t === null || t === undefined || !(t > 0)) return { kind: 'none' };
  if (isTargetMet(m.achieved, t)) return { kind: 'met' };
  return { kind: 'short', gap: Math.max(0, t - (m.achieved ?? 0)) };
}

export function sortTeamMembers<T extends { total?: TeamMoney | null }>(members: T[], sort: TeamSort): T[] {
  if (sort === 'LOWEST_PCT') return members;
  const rank = { short: 0, met: 1, none: 2 } as const;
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
