/**
 * Visibility campaigns + client Visibility Auditor — SHARED CONTRACT (Phase 1).
 * Design: platform/docs/plans/VISIBILITY-CAMPAIGNS-DESIGN.md ("## API contract (Phase 1)" is the prose twin of this file).
 *
 * Every parallel lane (scope + capture, campaign service, review/hold/audit, auditor grants, report/Excel, FE) imports
 * its user-facing copy, status/label constants, month helpers and request/response shapes from HERE, so the words and
 * shapes cannot drift between lanes. Pure: no Nest / Prisma runtime imports.
 *
 * DORMANT unless the tenant's `visibilityConfig.campaigns === true` (see isCampaignsOn). Every tenant without the switch
 * (Bajaj) is byte-identical: no campaign code path may run, no campaign key may appear in any existing payload.
 */
import type { VisibilityConfigSettings } from '../../tenant/tenant-settings.service';
import { istMonthKey, monthYearIST } from '../../common/ist-date';
// Pure leaves only (no Nest / Prisma runtime): the guide SERVICE must never be imported here — it imports the scope
// helper, which imports this contract (an import cycle).
import { isGuideMonth, shiftGuideMonth } from '../visibility-guide.resolve';

// ─────────────────────────────────────────────────────────────────────────────
// The switch
// ─────────────────────────────────────────────────────────────────────────────

/** The settings key (inside `visibilityConfig`) of the per-tenant switch. */
export const CAMPAIGNS_CONFIG_KEY = 'campaigns' as const;
/** Audit-row key written when the switch changes (mirrors `visibilityConfig.allowApproveOverride`). */
export const CAMPAIGNS_AUDIT_KEY = 'visibilityConfig.campaigns' as const;
/** Campaigns require exactly one capture window per month. */
export const CAMPAIGNS_REQUIRED_FREQUENCY = 1 as const;

/** THE campaigns check — strict `=== true`; anything else (absent / false / malformed) is OFF. */
export function isCampaignsOn(cfg: Pick<VisibilityConfigSettings, 'campaigns'> | null | undefined): boolean {
  return cfg?.campaigns === true;
}

/** The settings key (inside `visibilityConfig`) of the months campaigns ran (server-owned). */
export const CAMPAIGN_PERIODS_KEY = 'campaignPeriods' as const;
/** LEGACY (written only by an unreleased build of this branch): the first switch-on month. Read as a fallback only. */
export const CAMPAIGNS_FROM_MONTH_KEY = 'campaignsFromMonth' as const;

/** One stretch of whole IST months during which campaigns were on. `toMonth: null` = still on (open). */
export interface CampaignPeriod {
  fromMonth: string;
  toMonth: string | null;
  /**
   * Owner 2027-01-02: the period was closed IN its last month (switched off mid-month with campaign captures already
   * taken) — in that last month only the campaign outlets ALREADY CAPTURED count as due (report, Excel, dashboards, team
   * view, group roll-up, reminders); uncaptured campaign outlets are dropped. Absent = every member was due.
   */
  capturedOnlyLastMonth?: true;
}

/** True when `month` is the captured-only last month of a recorded period (see CampaignPeriod.capturedOnlyLastMonth). */
export function campaignCapturedOnlyMonth(cfg: { campaignPeriods?: unknown } | null | undefined, month: string): boolean {
  return parseCampaignPeriods(cfg?.campaignPeriods).some((p) => p.capturedOnlyLastMonth === true && p.toMonth === month);
}

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

/** A stored `campaignPeriods` value → the valid periods, sorted by fromMonth (malformed entries dropped). */
export function parseCampaignPeriods(raw: unknown): CampaignPeriod[] {
  if (!Array.isArray(raw)) return [];
  const out: CampaignPeriod[] = [];
  for (const p of raw) {
    const f = (p as { fromMonth?: unknown } | null)?.fromMonth;
    const t = (p as { toMonth?: unknown } | null)?.toMonth;
    if (typeof f !== 'string' || !MONTH_RE.test(f)) continue;
    if (t === null || t === undefined) out.push({ fromMonth: f, toMonth: null });
    else if (typeof t === 'string' && MONTH_RE.test(t) && t >= f) {
      const capturedOnly = (p as { capturedOnlyLastMonth?: unknown }).capturedOnlyLastMonth === true;
      out.push(capturedOnly ? { fromMonth: f, toMonth: t, capturedOnlyLastMonth: true } : { fromMonth: f, toMonth: t });
    }
  }
  return out.sort((a, b) => a.fromMonth.localeCompare(b.fromMonth));
}

/** The config slice the campaign-period helpers read (loose: stored JSON, the settings type or a scope config). */
type CampaignCfg = { campaigns?: boolean; campaignPeriods?: unknown; campaignsFromMonth?: string; campaignHistory?: boolean };

/** The settings key (inside `visibilityConfig`) of the lasting "campaigns were ever used" marker (server-owned). */
export const CAMPAIGN_HISTORY_KEY = 'campaignHistory' as const;

/**
 * The months campaigns ran, as periods. Source: `campaignPeriods`; else the LEGACY `campaignsFromMonth` as one open
 * period — only while the switch is on (a switched-off legacy value has no known end, so it is not guessed).
 */
export function campaignPeriodsOf(cfg: CampaignCfg | null | undefined): CampaignPeriod[] {
  const periods = parseCampaignPeriods(cfg?.campaignPeriods);
  if (periods.length) return periods;
  const from = cfg?.campaignsFromMonth;
  if (isCampaignsOn(cfg) && typeof from === 'string' && MONTH_RE.test(from)) return [{ fromMonth: from, toMonth: null }];
  return [];
}

/**
 * THE lasting campaign marker — the ONE rule every stream-aware / review consumer keys on: the switch is on NOW, OR the
 * server-owned `campaignHistory === true` (set the first time the switch turned on, kept forever), OR recorded campaign
 * periods exist. Owner decision 2027-01-02: after a switch-off the client KEEPS reviewing its photos (Visibility Auditor +
 * head office; Gifsy view-only) and reports / Excel / points stay two-stream; only ADDING campaign outlets stops (those
 * stay on isCampaignsOn). A tenant that never switched on (Bajaj) → false.
 */
export function hasCampaignScopeConfig(cfg: CampaignCfg | null | undefined): boolean {
  return isCampaignsOn(cfg) || cfg?.campaignHistory === true || campaignPeriodsOf(cfg).length > 0;
}

/** Alias of hasCampaignScopeConfig (same single rule) for call sites that read better as "has campaign history". */
export const hasCampaignHistory = hasCampaignScopeConfig;

/**
 * Owner decision 2027-01-01 (approved wording): "The system records the month campaigns were turned on; the campaign
 * rule applies only from that month onwards. Earlier months' reports, Excel and points stay exactly as they were.
 * Turning the switch off later doesn't rewrite campaign months either."
 *
 * True ⇔ `month` falls inside a recorded campaign period — REGARDLESS of the switch's current position (the switch only
 * controls whether NEW campaign behaviour — stamping, screens, queue — is active now). An open period counts up to
 * "forever" while the switch is on; if the data says OFF with an open period (inconsistent), it counts up to the
 * previous IST month only (never today's capture scope). No period recorded but the switch on (a tenant switched on
 * before periods existed — the next PUT /visibility/config seeds its period) → from the CURRENT IST month onwards only:
 * the rule is NEVER applied to a month before the first switch-on (a legacy `campaignsFromMonth` is already read as the
 * period by campaignPeriodsOf). Nothing recorded and off (Bajaj) → false.
 */
export function campaignRuleApplies(cfg: CampaignCfg | null | undefined, month: string, now: Date = new Date()): boolean {
  const periods = campaignPeriodsOf(cfg);
  if (periods.length === 0) return isCampaignsOn(cfg) && month >= currentIstMonth(now);
  const openEnd = isCampaignsOn(cfg) ? null : shiftCampaignMonth(currentIstMonth(now), -1);
  return periods.some((p) => {
    const to = p.toMonth ?? openEnd;
    return month >= p.fromMonth && (to === null || month <= to);
  });
}

/**
 * The periods after a switch write at IST month `cur` (server-owned — never from the request):
 *   - off → on: reopen the last period when it ended in the previous month or later (contiguous — no one-month gap
 *     period is invented); else append `{ fromMonth: cur, toMonth: null }`.
 *   - on → off, `keepCurrentMonth` false (NO campaign capture exists in `cur`): close the open period at the PREVIOUS
 *     month (the month being switched off runs under the normal scope from now on). A period opened this same month is
 *     then dropped (empty).
 *   - on → off, `keepCurrentMonth` true (a campaign capture already exists in `cur` — owner 2027-01-02: switching on and
 *     off never loses history): close the open period at `cur` itself, so those captures stay inside a campaign month
 *     (their stream in report / Excel / points); a period opened this same month becomes `{ fromMonth: cur, toMonth: cur }`.
 *     No open period recorded (legacy on-without-periods) → nothing to close.
 *   - unchanged → the periods as they are.
 */
export function nextCampaignPeriods(
  stored: CampaignPeriod[],
  before: boolean,
  after: boolean,
  cur: string,
  keepCurrentMonth = false,
): CampaignPeriod[] {
  const periods = stored.map((p) => ({ ...p }));
  if (before === after) return periods;
  const prev = shiftCampaignMonth(cur, -1);
  const last = periods[periods.length - 1];
  if (after) {
    if (last && last.toMonth === null) return periods;
    if (last && last.toMonth !== null && last.toMonth >= prev) {
      last.toMonth = null;
      delete last.capturedOnlyLastMonth; // reopened: the month runs as a normal campaign month again
      return periods;
    }
    return [...periods, { fromMonth: cur, toMonth: null }];
  }
  if (!last || last.toMonth !== null) return periods;
  if (keepCurrentMonth && last.fromMonth <= cur) {
    last.toMonth = cur;
    // Owner 2027-01-02: in this switch-off month only the campaign outlets already captured stay due.
    last.capturedOnlyLastMonth = true;
    return periods;
  }
  if (last.fromMonth > prev) return periods.slice(0, -1);
  last.toMonth = prev;
  return periods;
}

// ─────────────────────────────────────────────────────────────────────────────
// User-facing copy (refusals / warnings). Every refusal is explicit — no silent pass-through.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 403 on every /v1/visibility/campaigns/* WRITE route when the switch is off, and on every /v1/visibility/audit/* route
 * for a tenant WITHOUT the lasting campaign marker (hasCampaignScopeConfig — owner 2027-01-02: after a switch-off the
 * client keeps reviewing).
 */
export const CAMPAIGNS_OFF_MESSAGE = 'Visibility campaigns are not turned on for this client.';
/** 403 — a non-GIFSY_ADMIN tried to change the switch (sending it unchanged is fine). */
export const CAMPAIGNS_SWITCH_OWNER_ONLY_MESSAGE =
  'Only a Gifsy Admin can turn "Visibility campaigns" on or off. Nothing was changed.';
/** 403 — the generic Gifsy Settings writer may never change the switch. */
export const CAMPAIGNS_SWITCH_SETTINGS_PANEL_MESSAGE =
  'Visibility campaigns can only be switched on or off by a Gifsy Admin on Admin → Visibility → Config. Nothing was changed.';
/** 400 — turning on while frequencyPerMonth !== 1. */
export const CAMPAIGNS_NEED_FREQUENCY_ONE_MESSAGE =
  'Campaigns need one capture a month. Set Capture frequency to 1 first.';
/** 400 — changing frequencyPerMonth away from 1 while campaigns are on. */
export const CAMPAIGNS_FREQUENCY_LOCKED_MESSAGE = 'This client runs visibility campaigns, so the capture frequency stays at once a month. Nothing was changed.';
/** 400 — changing frequencyPerMonth away from 1 on a tenant that has run campaigns (lasting marker), switch off. */
export const CAMPAIGNS_HISTORY_FREQUENCY_LOCKED_MESSAGE =
  'This client has run visibility campaigns, so the capture frequency stays at once a month. Nothing was changed.';

/** 'YYYY-MM' → 'January 2027' (reuses the IST helper's month formatting; a malformed value is returned as-is). */
export function formatCampaignMonth(month: string): string {
  return monthYearIST(month);
}

/** 'Jan 2027 – Mar 2027' style range in long form; a single month reads as that month only. */
export function formatCampaignMonthRange(fromMonth: string, toMonth: string): string {
  return fromMonth === toMonth
    ? formatCampaignMonth(fromMonth)
    : `${formatCampaignMonth(fromMonth)} – ${formatCampaignMonth(toMonth)}`;
}

/** One overlap clash (an outlet already in another live campaign for overlapping months). */
export interface CampaignClash {
  outletId: string;
  outletCode: string;
  outletName: string | null;
  otherCampaignId: string;
  otherCampaignName: string;
  /** The OTHER campaign's active membership months. */
  otherFromMonth: string;
  otherToMonth: string;
  /** The months THIS campaign/membership would cover. */
  fromMonth: string;
  toMonth: string;
}

/** The clash message: names the outlet, the other campaign and both month ranges. */
export function campaignClashMessage(c: Pick<CampaignClash, 'outletCode' | 'otherCampaignName' | 'otherFromMonth' | 'otherToMonth' | 'fromMonth' | 'toMonth'>): string {
  return (
    `Outlet ${c.outletCode} is already in the campaign "${c.otherCampaignName}" for ` +
    `${formatCampaignMonthRange(c.otherFromMonth, c.otherToMonth)}, which overlaps ` +
    `${formatCampaignMonthRange(c.fromMonth, c.toMonth)}. An outlet can be in only one live campaign at a time.`
  );
}

/** How many clashes a refused date edit lists (the total is always given). */
export const CLASH_LIST_LIMIT = 20;

/** A date edit / End now / un-archive that would cause clashes is refused WHOLE. */
export function campaignDateEditClashMessage(total: number): string {
  const n = total === 1 ? '1 outlet' : `${total} outlets`;
  const shown = total > CLASH_LIST_LIMIT ? ` The first ${CLASH_LIST_LIMIT} are listed.` : '';
  return `This change would put ${n} in two live campaigns at once. Nothing was changed.${shown}`;
}

export const CAMPAIGN_NOT_FOUND_MESSAGE = 'Visibility campaign not found.';
export const CAMPAIGN_NAME_REQUIRED_MESSAGE = 'Give the campaign a name.';
export const CAMPAIGN_NAME_MAX = 120;
export const CAMPAIGN_NAME_TOO_LONG_MESSAGE = `The campaign name can be at most ${CAMPAIGN_NAME_MAX} characters.`;
export const CAMPAIGN_INSTRUCTIONS_MAX = 2000;
export const CAMPAIGN_INSTRUCTIONS_TOO_LONG_MESSAGE = `Instructions for reps can be at most ${CAMPAIGN_INSTRUCTIONS_MAX} characters.`;
export const CAMPAIGN_INVALID_MONTH_MESSAGE = 'Use a month in the form YYYY-MM (for example 2027-01).';
export const CAMPAIGN_END_BEFORE_START_MESSAGE = 'The end month must be the same as or after the start month.';
/** A new campaign (or a moved end month) cannot be in the past. */
export function campaignMonthInPastMessage(currentMonth: string): string {
  return `The month cannot be before the current month (${formatCampaignMonth(currentMonth)}).`;
}
export const CAMPAIGN_START_LOCKED_MESSAGE = 'This campaign has started — its start month can no longer change.';
export const CAMPAIGN_ENDED_READ_ONLY_MESSAGE = 'This campaign has ended — it can no longer be changed.';
export const CAMPAIGN_ARCHIVED_READ_ONLY_MESSAGE = 'This campaign is archived — un-archive it first to change it.';
export const CAMPAIGN_ARCHIVE_ONLY_BEFORE_START_MESSAGE =
  'Only a campaign that has not started yet can be archived. Use "End now" for a live campaign.';
export const CAMPAIGN_END_NOW_ONLY_LIVE_MESSAGE = 'Only a live campaign can be ended now.';
export const CAMPAIGN_MAX_SAMPLE_IMAGES = 3;
export const CAMPAIGN_TOO_MANY_SAMPLE_IMAGES_MESSAGE = `A campaign can have at most ${CAMPAIGN_MAX_SAMPLE_IMAGES} reference images.`;
export const CAMPAIGN_PREVIEW_EXPIRED_MESSAGE = 'This preview has expired or was already used. Preview the outlets again.';
export const CAMPAIGN_PREVIEW_NOTHING_TO_ADD_MESSAGE = 'None of these outlets can be added. See the reasons in the list.';
export const CAMPAIGN_UPLOAD_NO_CODE_COLUMN_MESSAGE = 'The file needs a column named "Outlet code".';
export const CAMPAIGN_FORM_NOT_PUBLISHED_MESSAGE =
  'This campaign has no published photo form yet. Publish the campaign form before reps can capture.';
export const CAMPAIGN_FORM_NO_DRAFT_MESSAGE = 'There is no draft to publish. Save the form first.';

// Two capture streams (owner 2027-01-01): STANDING (campaignId null, tenant form) and one per live campaign.
/** 400 — a campaign-stream capture / form / status for an outlet that is not a live member of that campaign this month. */
export function outletNotInCampaignMessage(campaignName: string): string {
  return `This outlet is not in the campaign "${campaignName}" this month.`;
}
/** 400 — a STANDING capture for an outlet that is only in the visibility programme through a campaign this month. */
export function campaignOnlyOutletMessage(campaignName: string): string {
  // Owner sign-off 2027-01-01 (exact wording).
  return `Capture this outlet under the campaign "${campaignName}".`;
}
/** 400 — the campaign-stream sales form was asked for without the outlet it is for. */
export const CAMPAIGN_STREAM_NEEDS_OUTLET_MESSAGE = 'Choose the outlet to load this campaign’s photo form.';

/** The campaign label of a capture / outlet that is not in a campaign (additive model: the normal standing scope). */
export const STANDING_CAMPAIGN_LABEL = 'Standing';
/** The campaign-filter value for "standing only (no campaign)" — report, Excel and audit queue. */
export const STANDING_CAMPAIGN_FILTER = 'STANDING' as const;

// Review / hold / auditor copy.
export const HOLD_REASON_REQUIRED_MESSAGE = 'Please give a reason for putting this capture on hold.';
export const HOLD_REASON_MAX = 500;
export const HOLD_REASON_TOO_LONG_MESSAGE = `The hold reason can be at most ${HOLD_REASON_MAX} characters.`;
export const HOLD_ONLY_PENDING_MESSAGE = 'Only a capture that is waiting for review can be put on hold.';
export const HOLD_ALREADY_MESSAGE = 'This capture is already on hold.';
/**
 * Q4 (owner 2027-01-01): on a tenant with campaign scope information (hasCampaignScopeConfig — switch on OR the lasting
 * campaignHistory marker OR recorded campaign periods; owner 2027-01-02: also after a switch-off) the CLIENT reviews its
 * own visibility photos; Gifsy is view-only. 403 on every Gifsy review
 * decision and the `readOnlyReason` / `reviewReadOnlyReason` shown to Gifsy.
 */
export const GIFSY_VIEW_ONLY_MESSAGE =
  'This client reviews its own visibility photos (Visibility Auditor and head office). Gifsy can view these captures but cannot approve, reject or review photos.';

/** A held capture shown to an auditor (read-only). */
export const HELD_READ_ONLY_TEXT = 'On hold — waiting for head office';
export const HELD_AUDITOR_CANNOT_DECIDE_MESSAGE =
  'This capture is on hold — only head office can approve or reject it now.';
export const AUDIT_ALREADY_DECIDED_MESSAGE = 'This capture has already been reviewed. Refresh to see the latest.';
/** Shown (and returned as a warning) when rejecting after the capture month ended. */
export const REJECT_AFTER_MONTH_WARNING =
  'The month for this capture has ended — the rep can no longer re-take it.';
export const AUDITOR_NO_GRANT_MESSAGE =
  'You do not have Visibility Auditor access for this client. Head office can turn it on for you on the Auditor access screen.';
export const AUDITOR_GRANT_NOT_MIS_MESSAGE = 'Only an active MIS user of this client can be a Visibility Auditor.';
export const AUDITOR_GRANT_ALREADY_MESSAGE = 'This user already has Visibility Auditor access.';
export const AUDITOR_GRANT_NOT_FOUND_MESSAGE = 'This user does not have Visibility Auditor access.';

/** Mirrors scratch approver grants (approver-grant.ts AUTO_REVOKE_TEXT). */
export type AuditorAutoRevokeReason = 'USER_DEACTIVATED' | 'USER_REMOVED' | 'USER_NOT_MIS';
export const AUDITOR_AUTO_REVOKE_TEXT: Record<AuditorAutoRevokeReason, string> = {
  USER_DEACTIVATED: 'Turned off automatically: user was deactivated',
  USER_REMOVED: 'Turned off automatically: user was removed',
  USER_NOT_MIS: 'Turned off automatically: user is no longer an MIS user',
};
/** The only role an auditor grant can be given to / is honoured for. */
export const AUDITOR_GRANT_ROLE = 'MIS_USER' as const;
/** AuditLog.entityType for grant changes. */
export const AUDITOR_GRANT_ENTITY = 'VisibilityAuditorGrant' as const;
/** AuditLog.entityType for campaign changes (one row per VisibilityCampaignEvent). */
export const CAMPAIGN_AUDIT_ENTITY = 'VisibilityCampaign' as const;

// ─────────────────────────────────────────────────────────────────────────────
// Status / label constants
// ─────────────────────────────────────────────────────────────────────────────

/** Campaign status — DERIVED, never stored (see deriveCampaignStatus). */
export type CampaignStatus = 'SCHEDULED' | 'LIVE' | 'ENDED' | 'ARCHIVED';
export const CAMPAIGN_STATUS_LABEL: Record<CampaignStatus, string> = {
  SCHEDULED: 'Scheduled',
  LIVE: 'Live',
  ENDED: 'Ended',
  ARCHIVED: 'Archived',
};

/**
 * Derived status for `currentMonth` ('YYYY-MM', IST): archived wins; then by whole months (endMonth inclusive).
 */
export function deriveCampaignStatus(
  c: { startMonth: string; endMonth: string; archivedAt: Date | string | null },
  currentMonth: string,
): CampaignStatus {
  if (c.archivedAt) return 'ARCHIVED';
  if (currentMonth < c.startMonth) return 'SCHEDULED';
  if (currentMonth > c.endMonth) return 'ENDED';
  return 'LIVE';
}

/** VisibilityCampaignEvent.action values (string column). */
export const CAMPAIGN_EVENT_ACTIONS = [
  'CREATED',
  'UPDATED',
  'OUTLETS_ADDED',
  'OUTLETS_REMOVED',
  'ENDED',
  'ARCHIVED',
  'FORM_PUBLISHED',
  // Audit S10 (2027-01-01): the draft save and the first-read copy of the tenant form are recorded too.
  'FORM_DRAFT_SAVED',
  'FORM_COPIED',
] as const;
export type CampaignEventAction = (typeof CAMPAIGN_EVENT_ACTIONS)[number];
export const CAMPAIGN_EVENT_LABEL: Record<CampaignEventAction, string> = {
  CREATED: 'Created the campaign',
  UPDATED: 'Changed the campaign',
  OUTLETS_ADDED: 'Added outlets',
  OUTLETS_REMOVED: 'Removed outlets',
  ENDED: 'Ended the campaign',
  ARCHIVED: 'Archived the campaign',
  FORM_PUBLISHED: 'Published the photo form',
  FORM_DRAFT_SAVED: 'Saved a draft of the photo form',
  FORM_COPIED: "Copied the client's photo form into this campaign",
};

/** Outlet preview row statuses (add-outlets preview → confirm). */
export const OUTLET_PREVIEW_STATUSES = [
  'WILL_ADD',
  'ALREADY_IN',
  'UNKNOWN_CODE',
  'NOT_APPLICABLE',
  'NOT_CAPTURABLE_WARN',
  'DUPLICATE_IN_FILE',
  'CLASH',
] as const;
export type OutletPreviewStatus = (typeof OUTLET_PREVIEW_STATUSES)[number];
export const OUTLET_PREVIEW_STATUS_LABEL: Record<OutletPreviewStatus, string> = {
  WILL_ADD: 'Will add',
  ALREADY_IN: 'Already in this campaign',
  UNKNOWN_CODE: 'Unknown outlet code',
  NOT_APPLICABLE: 'Not applicable — outside visibility scope',
  NOT_CAPTURABLE_WARN: 'Will add — but cannot be captured yet (KYC pending or parked)',
  DUPLICATE_IN_FILE: 'Duplicate row in the file',
  CLASH: 'Clash — already in another campaign',
};
/** Statuses that ARE added on confirm (the warning row is added, with its warning shown). */
export const OUTLET_PREVIEW_ADDABLE: ReadonlySet<OutletPreviewStatus> = new Set(['WILL_ADD', 'NOT_CAPTURABLE_WARN']);

/** Review state of a capture in the audit queue (On hold is NOT a capture status — it is SUBMITTED + holdAt). */
export type AuditReviewState = 'PENDING' | 'ON_HOLD' | 'APPROVED' | 'REJECTED' | 'CHANGES_REQUESTED';
export const AUDIT_REVIEW_STATE_LABEL: Record<AuditReviewState, string> = {
  PENDING: 'Waiting for review',
  ON_HOLD: 'On hold',
  APPROVED: 'Approved',
  REJECTED: 'Rejected',
  CHANGES_REQUESTED: 'Needs re-take',
};

/** Capture status + hold columns → the audit review state. */
export function auditReviewStateOf(c: { status: string; holdAt: Date | string | null }): AuditReviewState {
  if (c.status === 'SUBMITTED') return c.holdAt ? 'ON_HOLD' : 'PENDING';
  if (c.status === 'APPROVED' || c.status === 'REJECTED' || c.status === 'CHANGES_REQUESTED') return c.status;
  return 'PENDING';
}

/** Review-history label for the new event (platform reviewActionLabel has the same words). */
export const CAPTURE_ON_HOLD_EVENT_LABEL = 'Put on hold for head office';

// ─────────────────────────────────────────────────────────────────────────────
// Month helpers (IST). Reuse the repo's IST + guide-month helpers — never re-derive.
// ─────────────────────────────────────────────────────────────────────────────

/** The current IST month as 'YYYY-MM'. */
export function currentIstMonth(now: Date = new Date()): string {
  return istMonthKey(now);
}
/** True for a real 'YYYY-MM'. */
export function isCampaignMonth(v: unknown): v is string {
  return isGuideMonth(v);
}
/** 'YYYY-MM' shifted by n months. */
export function shiftCampaignMonth(month: string, n: number): string {
  return shiftGuideMonth(month, n);
}
/** The month of a capture window key ('YYYY-MM-Pn' → 'YYYY-MM'). */
export function monthOfWindowKey(windowKey: string): string {
  return windowKey.slice(0, 7);
}
/** Inclusive month ranges overlap ('YYYY-MM' strings compare lexicographically = chronologically). */
export function monthRangesOverlap(aFrom: string, aTo: string, bFrom: string, bTo: string): boolean {
  return aFrom <= bTo && bFrom <= aTo;
}
/** True when `month` is inside fromMonth..toMonth (inclusive). */
export function monthInRange(month: string, fromMonth: string, toMonth: string): boolean {
  return fromMonth <= month && month <= toMonth;
}

// ─────────────────────────────────────────────────────────────────────────────
// API shapes — campaigns (/v1/visibility/campaigns/*, GIFSY_ADMIN + CLIENT_ADMIN)
// ─────────────────────────────────────────────────────────────────────────────

export interface ActorRef {
  id: string;
  name: string | null;
  role: string | null;
}

export interface CampaignDto {
  id: string;
  name: string;
  startMonth: string;
  endMonth: string;
  instructions: string | null;
  sampleImageKeys: string[];
  /** Auth-gated view paths for sampleImageKeys (same order). */
  sampleImageUrls: string[];
  status: CampaignStatus;
  statusLabel: string;
  archivedAt: string | null;
  /** Active memberships (removedAt null). */
  outletCount: number;
  /** Published campaign-form version; null = not published yet (reps cannot capture). */
  formVersion: number | null;
  createdAt: string;
  createdBy: ActorRef;
  updatedAt: string;
  updatedBy: ActorRef | null;
}

export interface CampaignListQuery {
  status?: CampaignStatus;
  q?: string;
  page?: number;
  limit?: number;
}
export interface CampaignListResponse {
  campaigns: CampaignDto[];
  pagination: { page: number; limit: number; total: number; pages: number };
}

export interface CreateCampaignRequest {
  name: string;
  startMonth: string;
  endMonth: string;
  instructions?: string | null;
  sampleImageKeys?: string[];
}
/** Every key optional; an ABSENT key is unchanged. startMonth only before start; endMonth ≥ current month. */
export type UpdateCampaignRequest = Partial<CreateCampaignRequest>;
export interface CampaignResponse {
  campaign: CampaignDto;
}
/**
 * 409 thrown when a date edit / End now / un-archive / confirm is refused for clashes. The list rides under `details`
 * (the only extras key the global exception filter passes) → the HTTP body is
 * `{ success: false, error: message, details: { clashes, totalClashes } }`.
 */
export interface CampaignClashError {
  statusCode: 409;
  message: string;
  details: {
    clashes: CampaignClash[]; // first CLASH_LIST_LIMIT
    totalClashes: number;
  };
}

export interface SampleImageUploadResponse {
  key: string;
  viewUrl: string;
}

/** Add-outlets by filter (JSON). Each list empty/absent = no narrowing on that field. */
export interface OutletFilterPreviewRequest {
  states?: string[];
  zones?: string[];
  outletTypes?: string[];
  programs?: string[];
  subPrograms?: string[];
}

export interface OutletPreviewRow {
  /** Excel row number (1-based incl. header) for an upload; null for a filter preview. */
  rowNumber: number | null;
  outletCode: string;
  outletId: string | null;
  outletName: string | null;
  state: string | null;
  zone: string | null;
  status: OutletPreviewStatus;
  statusLabel: string;
  /** Plain-words reason / warning; for CLASH = campaignClashMessage(clash). */
  message: string | null;
  clash: CampaignClash | null;
}

export interface OutletPreviewResponse {
  previewId: string;
  /** Membership months the confirm will write: max(startMonth, current month) .. endMonth. */
  fromMonth: string;
  toMonth: string;
  rows: OutletPreviewRow[];
  counts: Record<OutletPreviewStatus, number>;
  /** Path to download the refused rows (everything not addable) as .xlsx. */
  refusedDownloadUrl: string | null;
}

export interface OutletConfirmRequest {
  previewId: string;
}
export interface OutletConfirmResponse {
  added: number;
  /** Rows refused at confirm (incl. clashes found under the lock that the preview did not see). */
  refused: OutletPreviewRow[];
  refusedDownloadUrl: string | null;
  campaign: CampaignDto;
}

/** EITHER the selected outlets OR every removable outlet matching the list's search (U3 "select all N matching"). */
export type OutletRemoveRequest =
  | { outletIds: string[] }
  | { matching: { q?: string }; expectedTotal: number };
export interface OutletRemoveResponse {
  removed: number;
  /** Memberships that already had a capture → ended at the previous month (history stays valid). */
  endedAtPreviousMonth: number;
  campaign: CampaignDto;
}

export interface CampaignOutletRow {
  membershipId: string;
  outletId: string;
  outletCode: string;
  outletName: string | null;
  state: string | null;
  zone: string | null;
  fromMonth: string;
  toMonth: string;
  addedAt: string;
  addedBy: ActorRef;
  removedAt: string | null;
  removedBy: ActorRef | null;
}
export interface CampaignOutletListQuery {
  q?: string;
  includeRemoved?: boolean;
  page?: number;
  limit?: number;
}
export interface CampaignOutletListResponse {
  outlets: CampaignOutletRow[];
  pagination: { page: number; limit: number; total: number; pages: number };
  /** U3: memberships "Remove all matching" would act on for this search (active, running this month or later). */
  removableTotal: number;
}

/** One campaign history event (append-only VisibilityCampaignEvent). */
export interface CampaignHistoryEvent {
  id: string;
  action: CampaignEventAction;
  actionLabel: string;
  /** { field: { before, after } } for CREATED/UPDATED; action-specific detail otherwise. */
  changes: Record<string, unknown>;
  outletCount: number | null;
  outletCodes: string[] | null;
  actor: { id: string; name: string; role: string };
  createdAt: string;
}
export interface CampaignHistoryResponse {
  events: CampaignHistoryEvent[]; // newest first
}

// Per-campaign photo form (owner decision 2026-12-31, open Q4) — reuses validateFormSchema + the existing builder.
export interface CampaignFormSchemaSnapshot {
  formSchema: Record<string, unknown>;
  version: number;
  publishedAt: string;
  publishedBy: ActorRef | null;
}
export interface CampaignFormResponse {
  campaignId: string;
  published: CampaignFormSchemaSnapshot | null;
  draft: { formSchema: Record<string, unknown>; savedAt: string; savedBy: ActorRef | null } | null;
  /** The tenant form version the campaign form was first copied from (null = not copied yet). */
  copiedFromTenantVersion: number | null;
}
export interface SaveCampaignFormDraftRequest {
  formSchema: Record<string, unknown>;
}

// ─────────────────────────────────────────────────────────────────────────────
// API shapes — audit (/v1/visibility/audit/*, MIS_USER with grant + CLIENT_ADMIN + GIFSY_ADMIN)
// ─────────────────────────────────────────────────────────────────────────────

export interface HoldInfo {
  heldAt: string;
  heldBy: ActorRef;
  reason: string;
}

export interface AuditQueueQuery {
  month?: string;
  campaignId?: string;
  state?: string;
  zone?: string;
  status?: AuditReviewState;
  q?: string;
  page?: number;
  limit?: number;
}

export interface AuditQueueRow {
  id: string;
  outletId: string;
  outletCode: string;
  outletName: string;
  state: string | null;
  zone: string | null;
  windowKey: string;
  month: string;
  /** null = a STANDING capture (no campaign); campaignName is then STANDING_CAMPAIGN_LABEL. */
  campaignId: string | null;
  campaignName: string;
  status: string;
  reviewState: AuditReviewState;
  reviewLabel: string;
  hold: HoldInfo | null;
  capturedAt: string | null;
  receivedAt: string;
  geoFenceOk: boolean | null;
  submittedBy: { name: string | null; employeeCode: string | null } | null;
}
export interface AuditQueueResponse {
  captures: AuditQueueRow[];
  counts: Record<AuditReviewState, number>;
  /** U14: every held capture of the tenant (standing or campaign), regardless of the filters ("On hold — waiting for you"). */
  heldTotal: number;
  pagination: { page: number; limit: number; total: number; pages: number };
}

export interface AuditCaptureDetail extends AuditQueueRow {
  formVersion: number;
  formValues: Record<string, unknown> | null;
  fieldLabels: Record<string, string>;
  media: Array<{ fieldId: string; key: string; url: string }>;
  photoReviews: Record<string, unknown>;
  /** Duplicate-photo flag: other captures holding the same photo — outlet code, stream and window (owner 2027-01-01). */
  duplicateMatches: Array<{
    hash: string;
    captureId: string;
    outletCode: string;
    windowKey: string;
    campaignId: string | null;
    stream: string;
  }>;
  reviewHistory: Array<{
    id: string;
    action: string;
    actionLabel: string;
    reasonCode: string | null;
    reason: string | null;
    actorName: string | null;
    actorRole: string | null;
    createdAt: string;
  }>;
  /** Campaign instructions + reference images (the rep saw the same). */
  /** null = a STANDING capture (no campaign — owner 2027-01-01: the auditor reviews standing captures too). */
  campaign: { id: string; name: string; instructions: string | null; sampleImageUrls: string[] } | null;
  /** Whether THIS caller may approve / reject / hold now. */
  canApprove: boolean;
  canReject: boolean;
  canHold: boolean;
  /** Plain words when the caller cannot act (e.g. HELD_READ_ONLY_TEXT for an auditor on a held capture). */
  readOnlyReason: string | null;
  /** S7: why Approve is not offered although the capture is otherwise decidable (a photo already rejected), else null. */
  approveBlockedReason?: string | null;
  /** The capture's month has ended → a reject is final (REJECT_AFTER_MONTH_WARNING). */
  monthEnded: boolean;
  /**
   * The capture version the caller is looking at — send it back as `expectedVersion` on approve / reject / hold; a
   * re-take in the meantime bumps it and the decision is refused (409 CAPTURE_CHANGED_MESSAGE). Same value the Gifsy
   * review uses.
   */
  currentVersion: number;
  /** GPS_POINT fields with their own distance to the outlet (same as the Gifsy review `geo`). */
  geo: Array<{ fieldId: string; label: string; value: unknown; usedForFence: boolean; ownDistanceMeters: number | null }>;
  /** Capture-level fence verdict + distance / accuracy (same as the Gifsy review `geoFence`). */
  geoFence: {
    geoFenceOk: boolean | null;
    distanceMeters: number | null;
    captureLat: number | null;
    captureLng: number | null;
    captureAccuracy: number | null;
  };
}
export interface AuditCaptureDetailResponse {
  capture: AuditCaptureDetail;
}

/** GET /v1/visibility/audit/me — may THIS caller open the visibility audit (the same gate every audit route uses). */
export interface AuditSelfCheckResponse {
  canAudit: boolean;
  role: string;
  /** The gate's own refusal words when canAudit is false. */
  reason?: string;
}

/** GET /v1/visibility/audit/campaigns — campaign names for the audit queue filter (read-only, tenant-scoped). */
export interface AuditCampaignOption {
  id: string;
  name: string;
  startMonth: string;
  endMonth: string;
  status: CampaignStatus;
  statusLabel: string;
}
export interface AuditCampaignListResponse {
  campaigns: AuditCampaignOption[];
}

export interface AuditRejectRequest {
  /** One of the existing visibility reject-reason codes. */
  reasonCode: string;
  reason?: string | null;
}
export interface HoldCaptureRequest {
  reason: string;
}
export interface AuditDecisionResponse {
  capture: AuditQueueRow;
  /** e.g. REJECT_AFTER_MONTH_WARNING. */
  warnings: string[];
}

// ─────────────────────────────────────────────────────────────────────────────
// API shapes — auditor grants (/v1/visibility/audit/grants*, CLIENT_ADMIN + GIFSY_ADMIN)
// ─────────────────────────────────────────────────────────────────────────────

export interface AuditorGrantRow {
  userId: string;
  name: string | null;
  phone: string | null;
  email: string | null;
  /** Live grant AND user still an ACTIVE MIS user of this tenant. */
  active: boolean;
  grantedAt: string;
  grantedBy: ActorRef | null;
  revokedAt: string | null;
  revokedBy: ActorRef | null;
  revokedReason: AuditorAutoRevokeReason | null;
  /** AUDITOR_AUTO_REVOKE_TEXT[revokedReason] or 'Turned off by <name>'; null while active. */
  revokedText: string | null;
}
export interface AuditorGrantListResponse {
  grants: AuditorGrantRow[];
  /** Active MIS users of this tenant without a live grant (the "Give access" picker). */
  eligibleUsers: Array<{ userId: string; name: string | null; phone: string | null; email: string | null }>;
}
export interface GrantAuditorRequest {
  userId: string;
}
export interface AuditorGrantResponse {
  grant: AuditorGrantRow;
}
