/**
 * Month-wise Visibility (POSM) report client + plain status words (VISIBILITY-POSM-DESIGN.md §17).
 * Backend: GET /v1/visibility/report[/tenant][/outlets] (visibility-report.service.ts) and the shared metric
 * definitions in api/src/visibility/visibility-metrics.ts.
 *
 * Old-app (imported) history: the API's rule (api/src/visibility/visibility-portal-go-live.ts — the same per-window
 * rule as the Excel report) decides; this file only shows it.
 *
 * The plain status words come from the ONE platform word list (`VISIBILITY_STATUS_WORDS`, lib/visibility-types.ts).
 * The older `visibilityApi.getReport/getTenantReport` + `VisibilityReport` type (per-window shape) are superseded by
 * this file.
 */
import { api } from '@/lib/api-client';
import { istMonthKey } from '@/lib/ist-date';
import { VISIBILITY_STATUS_WORDS } from '@/lib/visibility-types';

export const PLAIN_STATUSES = [
  'WAITING',
  'APPROVED',
  'NEEDS_RETAKE',
  'REJECTED',
  'CLOSED_NOT_APPROVED',
  'NOT_CAPTURED',
  'MISSED',
  'NOT_TRACKED',
  'PART_OLD_APP',
] as const;
export type PlainStatus = (typeof PLAIN_STATUSES)[number];

/** The words shown to people — from the ONE platform word list (= the API's PLAIN_STATUS_LABEL). */
export const PLAIN_STATUS_LABEL: Record<PlainStatus, string> = {
  WAITING: VISIBILITY_STATUS_WORDS.SUBMITTED,
  APPROVED: VISIBILITY_STATUS_WORDS.APPROVED,
  NEEDS_RETAKE: VISIBILITY_STATUS_WORDS.CHANGES_REQUESTED,
  REJECTED: VISIBILITY_STATUS_WORDS.REJECTED,
  CLOSED_NOT_APPROVED: VISIBILITY_STATUS_WORDS.CLOSED_NOT_APPROVED,
  NOT_CAPTURED: VISIBILITY_STATUS_WORDS.NOT_CAPTURED,
  MISSED: VISIBILITY_STATUS_WORDS.MISSED,
  NOT_TRACKED: VISIBILITY_STATUS_WORDS.NOT_TRACKED,
  PART_OLD_APP: VISIBILITY_STATUS_WORDS.PART_OLD_APP,
};

/**
 * One-line explanation per status (tile toggletips / list legend). "Needs re-take" and "Rejected" only ever apply
 * while the window is OPEN (the rep can still redo it); once it closes the same capture is "Not approved — window
 * closed" (a resubmit is refused), so no hint here ever tells a rep to do something they can't.
 */
export const PLAIN_STATUS_HINT: Record<PlainStatus, string> = {
  WAITING: 'Captured by the rep; Gifsy has not finished reviewing it.',
  APPROVED: 'Reviewed and approved — this visit counts as done.',
  NEEDS_RETAKE: 'One or more photos were sent back and the window is still open — the rep can re-take them.',
  REJECTED: 'The whole capture was rejected and the window is still open — the rep can capture again.',
  CLOSED_NOT_APPROVED: 'Photos were sent back or rejected and the window closed before a new capture — this visit was not approved.',
  NOT_CAPTURED: 'No capture yet, and the window is still open (or has not started).',
  MISSED: 'No capture by the time the window closed.',
  NOT_TRACKED: 'Imported month — the old app only kept approved visits, so a missing visit is not tracked.',
  PART_OLD_APP:
    'The window closed with no capture, but part of it was on the old app (it only sent approved visits) — the outlet may have been visited and not approved, so it is not counted as Missed.',
};

export interface StatusTally {
  /** Visits due. In an imported month: only the visits the old app recorded. */
  inScope: number;
  waiting: number;
  approved: number;
  needsRetake: number;
  rejected: number;
  closedNotApproved: number;
  notCaptured: number;
  missed: number;
  notTracked: number;
  /** Closed window partly on the old app, no capture (never "Missed"). */
  partOldApp: number;
  /** null for an imported month (not tracked). */
  coveragePct: number | null;
}

export interface BreakdownRow extends StatusTally {
  key: string;
  label: string;
}

export type ReportGroup = 'programme' | 'rep' | 'manager';

export interface MonthReport {
  month: string;
  windowKey: string | null;
  windows: Array<{ key: string; closed: boolean }>;
  windowClosed: boolean;
  frequencyPerMonth: number;
  outletScope: string[];
  programs?: string[];
  subPrograms?: string[];
  outletsInScope: number;
  /** A month before the portal went live (imported old-app history) — coverage / Missed are not tracked. */
  importedMonth?: boolean;
  /** Plain one-line reason, present when importedMonth. */
  importedMonthNote?: string;
  /** When this portal started capturing (ISO; earliest non-imported capture). null = no portal capture yet. */
  portalGoLive?: string | null;
  /** Present when a closed window is selected: how "in scope then" is decided (KYC approval date + its fallback). */
  pastWindowScopeNote?: string;
  summary: StatusTally;
  notCounted: { outOfScope: number; otherWindow: number };
  breakdowns: Record<ReportGroup, BreakdownRow[]>;
}

export interface ReportOutletRow {
  outletId: string;
  outletCode: string;
  outletName: string;
  programme: string | null;
  subProgramme: string | null;
  windowKey: string;
  status: PlainStatus;
  captureId: string | null;
  rep: string | null;
  manager: string | null;
  capturedBy: string | null;
  capturedOn: string | null;
  reviewedBy: string | null;
  reviewedOn: string | null;
  imported: boolean;
  /**
   * Visibility campaigns tenants ONLY (TWO CAPTURE STREAMS, owner 2027-01-01): a standing outlet that is also in a live
   * campaign has TWO rows for the month — `campaignId` null = the standing row, a string = that campaign's row. Rows are
   * keyed by (outletId, windowKey, campaignId). Absent (Bajaj, switch off) → one row per outlet, as before.
   */
  campaignId?: string | null;
  /** The campaign's name for a campaign row (null / absent = standing). */
  campaignName?: string | null;
  /** Server label of the row's stream: the campaign name, 'Standing', or 'Campaign no longer on file'. */
  campaign?: string | null;
}

/** Unique key of one report outlet row — (outletId, windowKey) plus the capture stream on campaigns tenants. */
export function reportOutletRowKey(r: Pick<ReportOutletRow, 'outletId' | 'windowKey' | 'campaignId'>): string {
  return `${r.outletId}|${r.windowKey}|${r.campaignId ?? ''}`;
}

export interface ReportOutletsPage {
  month: string;
  windowKey: string | null;
  status: PlainStatus | null;
  group: ReportGroup | null;
  groupKey: string | null;
  groupLabel: string | null;
  rows: ReportOutletRow[];
  pagination: { page: number; pageSize: number; total: number; pages: number };
}

export interface ReportQuery {
  month?: string;
  windowKey?: string;
  /**
   * Visibility campaigns tenants only: narrow to one campaign, or 'STANDING' (STANDING_CAMPAIGN_FILTER) for the
   * standing outlets only (the API ignores it when the switch is off).
   */
  campaignId?: string;
}

export interface OutletsQuery extends ReportQuery {
  status?: PlainStatus;
  group?: ReportGroup;
  groupKey?: string;
  page?: number;
  pageSize?: number;
}

function qs(params: object): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  }
  return parts.length ? `?${parts.join('&')}` : '';
}

const BASE = '/api/visibility/report';

export const visibilityReportApi = {
  /** GIFSY (`admin`) or CLIENT_ADMIN read-only (`tenant`) month report. */
  getReport(variant: 'admin' | 'tenant', q: ReportQuery = {}) {
    return api.get<MonthReport>(`${BASE}${variant === 'tenant' ? '/tenant' : ''}${qs(q)}`);
  },
  /** The outlets behind a tile and/or a breakdown row, paged. */
  getOutlets(variant: 'admin' | 'tenant', q: OutletsQuery = {}) {
    return api.get<ReportOutletsPage>(`${BASE}${variant === 'tenant' ? '/tenant' : ''}/outlets${qs(q)}`);
  },
};

/** The current IST month `YYYY-MM`. */
export function currentIstMonth(now: Date = new Date()): string {
  return istMonthKey(now);
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "Nov 2026" from "2026-11". */
export function monthLabel(month: string): string {
  const m = /^(\d{4})-(\d{2})$/.exec(month);
  if (!m) return month;
  return `${MONTHS[Number(m[2]) - 1] ?? m[2]} ${m[1]}`;
}

/**
 * Month options, newest first: the current IST month back `count` months (default 24 — covers the imported
 * old-app history from Apr 2025). Never a future month.
 */
export function monthOptions(count = 24, now: Date = new Date()): Array<{ value: string; label: string }> {
  const cur = currentIstMonth(now);
  let y = Number(cur.slice(0, 4));
  let mo = Number(cur.slice(5, 7));
  const out: Array<{ value: string; label: string }> = [];
  for (let i = 0; i < count; i++) {
    const value = `${y}-${String(mo).padStart(2, '0')}`;
    out.push({ value, label: monthLabel(value) });
    mo -= 1;
    if (mo === 0) { mo = 12; y -= 1; }
  }
  return out;
}

/** "P2" → "Window 2 (16–end)"-style label is owned by lib/visibility-window; this is the short form. */
export function windowShortLabel(windowKey: string): string {
  const m = /-P(\d+)$/.exec(windowKey);
  return m ? `Window ${m[1]}` : windowKey;
}
