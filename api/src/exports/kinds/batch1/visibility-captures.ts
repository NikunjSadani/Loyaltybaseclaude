/**
 * Visibility (POSM) report — kind `visibility-captures`, served by `GET /v1/visibility/report/export[?month=YYYY-MM]
 * [&windowKey=YYYY-MM-Pn]` (Gifsy + CLIENT_ADMIN). Redesigned 2026-11-20 (owner-approved, PLATFORM-WIDE): a MONTHLY,
 * plain-English workbook a client admin can read without help.
 *
 * Scope: one IST month (default = the request's IST month) or one window of it (old `windowKey` param, kept). Imported
 * old-app history is included in its month (Source = "Imported (old app)").
 *
 * Sheets (streamed in this order — the writer holds one sheet at a time):
 *   1. Visibility      — one row per capture (outlet × window): outlet, status in words, rep + manager, dates,
 *                        location check, reviewer, overall remark, then per CAMERA field (header = the field's LABEL)
 *                        a clickable photo link + decision + reason + reviewer + time + location.
 *   2. Review history  — one row per submitted version per photo (VisibilityCaptureSubmission + its review snapshot).
 *   3. Not captured    — in-scope outlets (visibilityUniverseWhere — the SAME rule as the report screen, with its
 *                        `activeDuring` option) with no capture for a window of the scope: "Not captured yet" while the
 *                        window is open (IST), "Missed" once closed, "Not started"; old-app windows per
 *                        visibility-portal-go-live ("Not tracked" / "No approved record — part of this window…").
 *   4. About           — what each status / column means, scope, generated-at, counts (= the Visibility sheet).
 *
 * Photo links are ABSOLUTE on the tenant's primary portal host (`pickTenantDomain` → `tenantPortalLink`, the ticket
 * e-mail rule: never a staging host in prod; fallback `<slug>.gifsy.in`) to the authenticated viewer page
 * `/visibility/photo?key=…` (platform app/visibility/photo) — a page navigation, so the normal sign-in / session renewal
 * applies; the image itself is still served by the role-gated media endpoint.
 *
 * Paging: captures ≤ 2,000 per page, keyset on (windowKey, outletCode, id); per page ONE query each for duplicate
 * hashes, reference geo and reviewer names (cached across pages). The tenant's sales directory (names, designations,
 * reporting chain) is read ONCE. No N+1.
 */
import { BadRequestException, ForbiddenException, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { istMonthKey } from '../../../common/ist-date';
import type { XlsxCell } from '../../../common/xlsx-stream';
import { TenantService } from '../../../tenant/tenant.service';
import { TenantSettingsService } from '../../../tenant/tenant-settings.service';
import { pickTenantDomain, tenantPortalLink } from '../../../tickets/ticket-link';
import { firstActiveApproverId } from '../../../sales/sales-hierarchy-access.helper';
import { isVacantLogin } from '../../../admin-core/hierarchy-persistence';
import {
  evaluateVisibleWhen,
  isFieldRequired,
  outletContextValues,
  readMediaValue,
  readPhotoReviews,
  type FormField,
  type PhotoReview,
} from '../../../visibility/visibility-form.helper';
import {
  classifyPhotoFence,
  evaluatePhotoFence,
  haversineMeters,
  outletMasterFencePolicy,
  type PhotoFenceStatus,
} from '../../../visibility/geo-fence.helper';
import { windowsForMonth } from '../../../visibility/visibility-window.helper';
import { isWindowInFrequency, visibilityReportScopeError, windowPhase, windowRangeUtc } from '../../../visibility/visibility-report-scope';
import {
  classifyWindowAgainstGoLive,
  IMPORTED_MONTH_NOTE,
  isImportedVisibilityCapture,
  visibilityPortalGoLive,
} from '../../../visibility/visibility-portal-go-live';
import {
  VISIBILITY_KYC_DATE_FALLBACK_NOTE,
  VISIBILITY_NO_KYC_DATE_WHERE,
  visibilityCampaignDueMembershipWhere,
  visibilityWindowUniverseWhere,
  withoutCampaignScope,
} from '../../../visibility/visibility-scope.helper';
import {
  AUDIT_REVIEW_STATE_LABEL,
  CAMPAIGN_NOT_FOUND_MESSAGE,
  campaignRuleApplies,
  hasCampaignScopeConfig,
  STANDING_CAMPAIGN_FILTER,
} from '../../../visibility/campaigns/campaigns.contract';
import { windowClosedSafe } from '../../../visibility/visibility-metrics';
import { APPROVE_OVERRIDE_REASON_CODE } from '../../../visibility/visibility-review-events';
import {
  VISIBILITY_STATUS_ORDER,
  VISIBILITY_WORDS,
  istHumanDateTime,
  locationWords,
  monthLabel,
  reasonCodeLabel,
  reasonText,
  visibilityStatusWords,
} from '../../../visibility/visibility-report-labels';
import {
  expectedPosmCellText,
  guidePhotoFields,
  loadEnabledGuide,
  resolveGuideFor,
} from '../../../visibility/visibility-guide.read';
import { isGuideMonth } from '../../../visibility/visibility-guide.resolve';
import { campaignFormKey, loadCampaignFormSchemas } from '../../../visibility/campaigns/campaign-form.helper';
import type { ExportKindDef, ExportRunContext } from '../../export-kinds';
import { labelForCode, loadOutletTypeDisplayNamesByCode } from '../../../common/outlet-type-display';
import { BATCH1_PAGE_SIZE, optionalString, rawObject, utcDateKey } from './common';

export interface VisibilityCapturesParams {
  /** `YYYY-MM` (IST). Absent (and no windowKey) = the request's IST month. */
  month?: string;
  /** One window `YYYY-MM-Pn` of a month (backward-compatible param). */
  windowKey?: string;
  /** Server-set origin (only used for photo links in a LOCAL environment). */
  requestOrigin?: string;
  /** Visibility campaigns (campaigns-on tenants only): one campaign's visits + outlets. Ignored when the switch is off. */
  campaignId?: string;
}

/**
 * Visibility campaigns (VISIBILITY-CAMPAIGNS-DESIGN.md) — columns that exist ONLY for a tenant with
 * `visibilityConfig.campaigns === true` (the same tenant-gated pattern as "Approved by override"). Every other tenant
 * (Bajaj) keeps exactly today's headers, rows and About text.
 *   - "Campaign" right after the outlet columns (Visibility + Not captured sheets);
 *   - "Reviewed by role" right after "Reviewed on";
 *   - "Held by" / "Held on" / "Hold reason" right after "Overall remark";
 *   - Status "On hold" for a capture waiting for review that an auditor put on hold (SUBMITTED + holdAt).
 */
export const VISIBILITY_CAMPAIGN_HEADER = 'Campaign';
export const VISIBILITY_REVIEWED_ROLE_HEADER = 'Reviewed by role';
export const VISIBILITY_HOLD_HEADERS = ['Held by', 'Held on', 'Hold reason'] as const;
/** The status word of a held capture (the contract's label — same words as the audit queue). */
export const VISIBILITY_ON_HOLD_STATUS = AUDIT_REVIEW_STATE_LABEL.ON_HOLD;
/** Campaign cell of a visit / outlet with no campaign (never a silent blank). */
/** A visit / outlet with no campaign = the standing visibility scope (additive model, owner 2027-01-01). */
export const NO_CAMPAIGN_CELL = 'Standing';
/** Campaign cell when the stamped campaign can no longer be read. */
export const CAMPAIGN_MISSING_CELL = 'Campaign no longer on file';

/** Reviewer role in plain words (campaigns-on tenants only). An MIS user who reviews is a Visibility Auditor. */
export const REVIEWER_ROLE_WORDS: Record<string, string> = {
  GIFSY_ADMIN: 'Gifsy Admin',
  GIFSY_STAFF: 'Gifsy Staff',
  CLIENT_ADMIN: 'Head office (Client Admin)',
  MIS_USER: 'Visibility Auditor',
};
export function reviewerRoleWords(role: string | null | undefined): string {
  if (!role) return '';
  return REVIEWER_ROLE_WORDS[role] ?? role;
}

/** Review-event actions that are a reviewer's DECISION (the "Reviewed by role" source). */
const DECISION_ACTIONS = ['PHOTO_APPROVED', 'PHOTO_REJECTED', 'CAPTURE_APPROVED_ALL', 'CAPTURE_REJECTED_ALL'] as const;

const BASE_IDX = (h: (typeof VISIBILITY_REPORT_BASE_HEADERS)[number]) => VISIBILITY_REPORT_BASE_HEADERS.indexOf(h);

/**
 * Campaigns-on only: the fixed Visibility-sheet cells (headers OR one row's values, in VISIBILITY_REPORT_BASE_HEADERS
 * order) with the campaign cells placed — Campaign after "State", the role after "Reviewed on", the hold cells after
 * "Overall remark". ONE function for headers and rows, so they can never drift apart.
 */
export function withCampaignCells<T>(base: readonly T[], extra: { campaign: T; role: T; hold: readonly [T, T, T] }): T[] {
  const s = BASE_IDX('State');
  const r = BASE_IDX('Reviewed on');
  const o = BASE_IDX('Overall remark');
  return [
    ...base.slice(0, s + 1),
    extra.campaign,
    ...base.slice(s + 1, r + 1),
    extra.role,
    ...base.slice(r + 1, o + 1),
    ...extra.hold,
    ...base.slice(o + 1),
  ];
}

/** The fixed columns of the "Visibility" sheet (per-photo groups follow). */
export const VISIBILITY_REPORT_BASE_HEADERS = [
  'Outlet Code', 'Outlet Name', 'Outlet Type', 'Programme', 'Sub-programme', 'City', 'State', 'Window', 'Source',
  'Status', 'Captured by', 'Rep code', 'Rep designation', 'Manager', 'Captured on', 'Submitted on', 'Re-takes',
  'Location check', 'Duplicate photo', 'Reviewed by', 'Reviewed on', 'Overall remark',
] as const;

/**
 * Approve-override (tenant-scoped): "Yes" when the capture's CURRENT version was approved by overriding a rejection,
 * blank otherwise. The column exists ONLY for a tenant with `visibilityConfig.allowApproveOverride` ON — every other
 * tenant's workbook (Deoleo) keeps exactly today's columns.
 */
export const VISIBILITY_OVERRIDE_HEADER = 'Approved by override';

/** Per CAMERA field: `<Label> – <suffix>`. */
export const VISIBILITY_PHOTO_SUFFIXES = ['Photo', 'Decision', 'Reason', 'Reviewed by', 'Reviewed on', 'Location'] as const;

/**
 * D10 (Visibility Guide): a client with an ENABLED guide gets one extra column per photo, right after "Photo" —
 * `<Label> – Expected POSM`. Every other client keeps VISIBILITY_PHOTO_SUFFIXES exactly (byte-identical workbook).
 */
export const VISIBILITY_EXPECTED_POSM_SUFFIX = 'Expected POSM';
export const VISIBILITY_PHOTO_SUFFIXES_WITH_GUIDE = [
  'Photo', VISIBILITY_EXPECTED_POSM_SUFFIX, 'Decision', 'Reason', 'Reviewed by', 'Reviewed on', 'Location',
] as const;

/** D-F3: every Expected POSM cell when the guide could not be read (column kept). */
export const GUIDE_UNAVAILABLE_CELL = 'Guide unavailable';
/** D-F8: the capture's windowKey has no readable YYYY-MM. */
export const GUIDE_MONTH_UNKNOWN_CELL = 'No guide — capture month unknown';
const guideExportLogger = new Logger('VisibilityCapturesExport');

export const VISIBILITY_HISTORY_HEADERS = [
  'Outlet Code', 'Outlet Name', 'Window', 'Version', 'Submitted on', 'Photo', 'Photo link', 'Decision', 'Reason',
  'Reviewed by', 'Reviewed on',
] as const;

export const VISIBILITY_NOT_CAPTURED_HEADERS = [
  'Outlet Code', 'Outlet Name', 'Outlet Type', 'Programme', 'Sub-programme', 'City', 'State', 'Assigned rep',
  'Rep code', 'Manager', 'Window', 'Status',
] as const;

export const SOURCE_IMPORTED = 'Imported (old app)';
export const SOURCE_PORTAL = 'Portal app';


const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const WINDOW_RE = /^(\d{4}-(?:0[1-9]|1[0-2]))-P[1-4]$/;

/**
 * Excel's hyperlink limit is ~65,530 per worksheet; beyond this many a sheet gets the URL as plain text instead (and the
 * About sheet says so). Mutable object so a spec can lower it.
 */
export const VISIBILITY_LINK_LIMIT = { perSheet: 60_000 };

/** The one "Not tracked" row of an old-app window on the Not captured sheet (shared wording — visibility-portal-go-live). */
export const NOT_TRACKED_MESSAGE = IMPORTED_MONTH_NOTE;

/** Not-captured status for a closed window that was partly on the old app (shared word — visibility-report-labels). */
export const PART_OLD_APP_STATUS = VISIBILITY_WORDS.PART_OLD_APP;

/** The in-app path of the photo viewer page for a stored object key. */
export function visibilityPhotoPath(key: string): string {
  return `/visibility/photo?key=${encodeURIComponent(key)}`;
}

type Schema = { fields?: FormField[] } | undefined;
type PhotoColumn = { fieldId: string; label: string };

const cameraFields = (s: Schema): FormField[] =>
  (s?.fields ?? [])
    .map((f, i) => ({ f, i }))
    .filter(({ f }) => f && f.type === 'CAMERA' && typeof f.id === 'string')
    .sort((a, b) => (a.f.order ?? a.i) - (b.f.order ?? b.i) || a.i - b.i)
    .map(({ f }) => f);

/**
 * The per-photo column groups: the union of CAMERA fields across the form versions used by the scope, ordered by the
 * CURRENT form (fields no longer on it follow, newest version first); header = the field's label (current form's
 * wording, else the newest version's). Repeated labels get " (2)", " (3)" so every header is unique. No captures →
 * the current form's photos.
 */
export function planPhotoColumns(current: Schema, usedNewestFirst: Schema[]): PhotoColumn[] {
  const used = new Map<string, FormField>();
  for (const s of usedNewestFirst) for (const f of cameraFields(s)) if (!used.has(f.id)) used.set(f.id, f);
  const order: FormField[] = [];
  const seen = new Set<string>();
  const currentFields = cameraFields(current);
  for (const f of currentFields) {
    if (usedNewestFirst.length === 0 || used.has(f.id)) {
      order.push(f);
      seen.add(f.id);
    }
  }
  for (const [id, f] of used) if (!seen.has(id)) order.push(f);
  const labelOf = new Map(currentFields.map((f) => [f.id, f.label]));
  const counts = new Map<string, number>();
  return order.map((f) => {
    const base = String(labelOf.get(f.id) ?? f.label ?? '').trim() || 'Photo';
    const n = (counts.get(base.toLowerCase()) ?? 0) + 1;
    counts.set(base.toLowerCase(), n);
    return { fieldId: f.id, label: n === 1 ? base : `${base} (${n})` };
  });
}

/** How many "used before" captures the Duplicate photo cell names (the rest → "+N more"). */
export const DUPLICATE_CELL_LIST_CAP = 3;

/**
 * Campaign tenants (owner sign-off 2027-01-01): the Duplicate photo cell says WHERE the photo was used before — per page
 * capture, the OTHER captures sharing a photo hash as "<outlet code> · <Standing | campaign name> · <window>". Only
 * called for tenants with campaign history; Bajaj keeps duplicateCaptureIds ("Yes"/"No"), unchanged.
 */
async function duplicateSourcesByCapture(
  ctx: ExportRunContext,
  captureIds: string[],
  campaignLabel: (id: string | null) => string,
): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (captureIds.length === 0) return out;
  const own = await ctx.prisma.visibilityImageHash.findMany({
    where: { clientId: ctx.clientId, captureId: { in: captureIds } },
    select: { hash: true, captureId: true },
  });
  const hashes = [...new Set(own.map((h) => h.hash))];
  if (hashes.length === 0) return out;
  const sharing = await ctx.prisma.visibilityImageHash.findMany({
    where: { clientId: ctx.clientId, hash: { in: hashes } },
    select: { hash: true, captureId: true, capture: { select: { outletCode: true, windowKey: true, campaignId: true } } },
  });
  const byHash = new Map<string, Map<string, string>>();
  for (const h of sharing) {
    const m = byHash.get(h.hash) ?? new Map<string, string>();
    const c = h.capture as { outletCode?: string; windowKey?: string; campaignId?: string | null } | null;
    m.set(h.captureId, `${c?.outletCode ?? ''} · ${campaignLabel(c?.campaignId ?? null)} · ${c?.windowKey ?? ''}`);
    byHash.set(h.hash, m);
  }
  for (const o of own) {
    const holders = byHash.get(o.hash);
    if (!holders) continue;
    const list = out.get(o.captureId) ?? [];
    for (const [id, label] of holders) if (id !== o.captureId && !list.includes(label)) list.push(label);
    if (list.length) out.set(o.captureId, list);
  }
  return out;
}

/** The Duplicate photo cell for a campaign tenant: "No", or "Yes — same photo as A · Standing · 2026-11-P1; …". */
export function duplicateCellWithSources(sources: string[] | undefined): string {
  if (!sources || sources.length === 0) return 'No';
  const shown = sources.slice(0, DUPLICATE_CELL_LIST_CAP).join('; ');
  const more = sources.length > DUPLICATE_CELL_LIST_CAP ? ` +${sources.length - DUPLICATE_CELL_LIST_CAP} more` : '';
  return `Yes — same photo as ${shown}${more}`;
}

/** Ids (of the given page) whose photo hash also appears on a DIFFERENT capture of the tenant. */
async function duplicateCaptureIds(ctx: ExportRunContext, captureIds: string[]): Promise<Set<string>> {
  const dup = new Set<string>();
  if (captureIds.length === 0) return dup;
  const own = await ctx.prisma.visibilityImageHash.findMany({
    where: { clientId: ctx.clientId, captureId: { in: captureIds } },
    select: { hash: true },
  });
  const hashes = [...new Set(own.map((h) => h.hash))];
  if (hashes.length === 0) return dup;
  const sharing = await ctx.prisma.visibilityImageHash.findMany({
    where: { clientId: ctx.clientId, hash: { in: hashes } },
    select: { hash: true, captureId: true },
  });
  const byHash = new Map<string, Set<string>>();
  for (const h of sharing) byHash.set(h.hash, (byHash.get(h.hash) ?? new Set<string>()).add(h.captureId));
  const inPage = new Set(captureIds);
  for (const ids of byHash.values()) if (ids.size > 1) for (const id of ids) if (inPage.has(id)) dup.add(id);
  return dup;
}

/**
 * Reference geo per partner — the latest APPROVED KYC board-photo geo (the SAME source the capture-time fence uses on
 * a non-outlet-master tenant). Partners with none are absent (→ photos read "Unverifiable").
 */
async function referenceGeoByPartnerId(ctx: ExportRunContext, partnerIds: string[]): Promise<Map<string, { lat: number; lng: number }>> {
  const map = new Map<string, { lat: number; lng: number }>();
  const ids = [...new Set(partnerIds.filter((p): p is string => !!p))];
  if (ids.length === 0) return map;
  const partners = await ctx.prisma.channelPartner.findMany({
    where: { id: { in: ids }, clientId: ctx.clientId },
    select: {
      id: true,
      kycSubmissions: {
        where: { status: 'APPROVED', boardPhotoLat: { not: null }, boardPhotoLng: { not: null } },
        orderBy: { createdAt: 'desc' },
        take: 1,
        select: { boardPhotoLat: true, boardPhotoLng: true },
      },
    },
  });
  for (const p of partners) {
    const sub = p.kycSubmissions?.[0];
    if (sub && sub.boardPhotoLat != null && sub.boardPhotoLng != null) {
      map.set(p.id, { lat: Number(sub.boardPhotoLat), lng: Number(sub.boardPhotoLng) });
    }
  }
  return map;
}

/** The tenant's sales people, read once: names, codes, designations and the reporting chain. */
async function loadSalesDirectory(ctx: ExportRunContext) {
  const rows = await ctx.prisma.salesUser.findMany({
    where: { clientId: ctx.clientId },
    select: {
      id: true,
      reportingToId: true,
      isActive: true,
      deletedAt: true,
      employeeCode: true,
      user: { select: { name: true, phone: true, status: true } },
      hierarchyLevel: { select: { name: true } },
    },
  });
  const list = Array.isArray(rows) ? rows : [];
  const byId = new Map(list.map((r) => [r.id, r]));
  // Vacant logins (2026-12-22): a manager whose login can never act (no real phone / not ACTIVE / "Vacant") is skipped
  // like any vacant level — the same rule as the approver walks.
  const nodes = list.map((r) => ({
    id: r.id,
    reportingToId: r.reportingToId,
    isActive: r.isActive,
    deletedAt: r.deletedAt,
    vacantLogin: isVacantLogin(r.user),
  }));
  const managerCache = new Map<string, string>();
  return {
    person(id: string | null | undefined) {
      const r = id ? byId.get(id) : undefined;
      return r
        ? { name: r.user?.name ?? '', code: r.employeeCode ?? '', designation: r.hierarchyLevel?.name ?? '' }
        : { name: '', code: '', designation: '' };
    },
    /** "Name (Designation)" of the first ACTIVE manager up the chain (vacant levels skipped), or ''. */
    manager(id: string | null | undefined): string {
      if (!id) return '';
      const hit = managerCache.get(id);
      if (hit !== undefined) return hit;
      const mid = firstActiveApproverId(id, nodes);
      const m = mid ? byId.get(mid) : undefined;
      const name = m?.user?.name ?? '';
      const text = m ? (m.hierarchyLevel?.name ? `${name} (${m.hierarchyLevel.name})` : name) : '';
      managerCache.set(id, text);
      return text;
    },
  };
}

/** User id → name, batched per page and cached across the export. */
function userNameCache(ctx: ExportRunContext) {
  const cache = new Map<string, string>();
  return {
    async load(ids: Iterable<string | null | undefined>) {
      const missing = [...new Set([...ids].filter((i): i is string => !!i && !cache.has(i)))];
      if (missing.length === 0) return;
      const users = await ctx.prisma.user.findMany({ where: { id: { in: missing } }, select: { id: true, name: true } });
      for (const id of missing) cache.set(id, '');
      for (const u of users) cache.set(u.id, u.name ?? '');
    },
    name: (id: string | null | undefined) => (id ? cache.get(id) ?? '' : ''),
  };
}

/** User id → role (campaigns-on tenants only — the "Reviewed by role" fallback for events without actorRole). */
function userRoleCache(ctx: ExportRunContext) {
  const cache = new Map<string, string>();
  return {
    async load(ids: Iterable<string | null | undefined>) {
      const missing = [...new Set([...ids].filter((i): i is string => !!i && !cache.has(i)))];
      if (missing.length === 0) return;
      const rows = await ctx.prisma.user.findMany({ where: { id: { in: missing } }, select: { id: true, role: true } });
      for (const id of missing) cache.set(id, '');
      for (const u of rows ?? []) cache.set(u.id, (u.role as string | null) ?? '');
    },
    role: (id: string | null | undefined) => (id ? cache.get(id) ?? '' : ''),
  };
}

/** The campaign columns of a capture row (selected ONLY when the tenant's campaigns switch is on). */
interface CampaignCaptureCols {
  campaignId?: string | null;
  holdAt?: Date | null;
  holdByUserId?: string | null;
  holdReason?: string | null;
}

const asValues = (v: Prisma.JsonValue | null | undefined): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/** The review with the latest reviewedAt (ties: the later entry), or null. */
function latestReview(reviews: Record<string, PhotoReview>): PhotoReview | null {
  let best: PhotoReview | null = null;
  let bestT = -Infinity;
  for (const r of Object.values(reviews)) {
    const t = Date.parse(r.reviewedAt);
    const tt = Number.isFinite(t) ? t : -Infinity;
    if (!best || tt >= bestT) {
      best = r;
      bestT = tt;
    }
  }
  return best;
}

const num = (v: unknown): number | null => (v == null ? null : Number.isFinite(Number(v)) ? Number(v) : null);

function decisionWord(status: 'APPROVED' | 'REJECTED'): string {
  return status === 'APPROVED' ? 'Approved' : 'Rejected';
}

/**
 * The scope's month + the capture windows to read + the windows an outlet is expected to cover (Not-captured sheet).
 * A month reads every possible window key P1..P4 (imported months and frequency changes never drop a capture).
 */
function resolveScope(params: VisibilityCapturesParams, now: Date) {
  if (params.windowKey) return { month: params.windowKey.slice(0, 7), readWindows: [params.windowKey] };
  const month = params.month ?? istMonthKey(now);
  return { month, readWindows: [1, 2, 3, 4].map((n) => `${month}-P${n}`) };
}

/**
 * The windows an in-scope outlet was expected to cover: the windows of the tenant's CURRENT frequency only. A window
 * from an earlier frequency (its captures are still listed) has no known day range — the frequency history is not
 * stored — so it never produces Missed / Not captured rows (stated on About).
 */
function expectedWindowsFor(params: VisibilityCapturesParams, month: string, freq: number): string[] {
  if (params.windowKey) return isWindowInFrequency(params.windowKey, freq) ? [params.windowKey] : [];
  try {
    return windowsForMonth(month, freq);
  } catch {
    return [];
  }
}

async function runVisibilityCaptures(
  ctx: ExportRunContext,
  params: VisibilityCapturesParams,
  out: Parameters<ExportKindDef<VisibilityCapturesParams>['run']>[2],
): Promise<{ rowCount: number }> {
  const { prisma, clientId } = ctx;
  const tenant = ctx.moduleRef.get(TenantService, { strict: false });
  if (!(await tenant.resolveVisibilityEnabled(clientId))) {
    throw new ForbiddenException('Visibility is not enabled for this tenant.');
  }
  const settings = ctx.moduleRef.get(TenantSettingsService, { strict: false });
  const cfg = (await settings.getEffectiveSettings(clientId)).visibilityConfig;
  const radiusMeters = cfg.geoFence.radiusMeters;
  const freq = cfg.frequencyPerMonth ?? 1;
  const client = await prisma.client.findUnique({ where: { id: clientId }, select: { features: true } });
  const outletMasterGeo = ((client?.features ?? {}) as Record<string, unknown>).outletMasterGeo === true;
  const scope = resolveScope(params, ctx.now);
  // Same 400s as the endpoint (worker re-check): no future month; no window the frequency doesn't have.
  const windowHasCaptures = params.windowKey
    ? (await prisma.visibilityCapture.count({ where: { clientId, windowKey: params.windowKey } })) > 0
    : false;
  const scopeErr = visibilityReportScopeError(params, freq, ctx.now, windowHasCaptures);
  if (scopeErr) throw new BadRequestException(scopeErr);
  // CAPTURE STREAMS (owner 2027-01-01): a tenant with campaign scope information (switch on OR recorded campaign
  // periods — a switched-off tenant's past campaign months keep their campaign stream) has a STANDING capture stream
  // (campaignId NULL) and a CAMPAIGN stream per live membership of a campaign month. `streamed` drives the Not
  // captured sheet (one expected visit per outlet × window × stream) and the campaign-form lookup of campaign
  // captures. Bajaj (no campaign key): false → today's workbook.
  const streamed = hasCampaignScopeConfig(cfg);
  // The campaign DISPLAY (Campaign / Reviewed-by-role / hold columns, the Not captured Campaign cell, the About rows) and
  // the campaign filter follow the SAME rule: a switched-off tenant with recorded periods still has two captures per
  // outlet-month in its campaign months, so every row must say its stream. Neither switch nor periods (Bajaj) → false,
  // campaignFilter null, and every query, header, row and About line below is exactly today's. (Name kept: it means
  // "campaign columns shown", not the switch — the export never changes capture behaviour.)
  const campaignsOn = streamed;
  let campaignFilter: string | null = null;
  const campaignNameById = new Map<string, string>();
  if (campaignsOn) {
    const rows = await prisma.visibilityCampaign.findMany({ where: { clientId }, select: { id: true, name: true } });
    for (const r of rows ?? []) campaignNameById.set(r.id, r.name);
    if (params.campaignId) {
      // "Standing (no campaign)" (additive model, owner 2027-01-01) or one campaign. Unknown / another tenant's
      // campaign → a loud 400, never an empty file that reads as "no visits".
      if (params.campaignId !== STANDING_CAMPAIGN_FILTER && !campaignNameById.has(params.campaignId)) {
        throw new BadRequestException(CAMPAIGN_NOT_FOUND_MESSAGE);
      }
      campaignFilter = params.campaignId;
    }
  }
  const standingOnly = campaignFilter === STANDING_CAMPAIGN_FILTER;
  const campaignCell = (id: string | null | undefined): string =>
    id && id !== STANDING_CAMPAIGN_FILTER ? campaignNameById.get(id) ?? CAMPAIGN_MISSING_CELL : NO_CAMPAIGN_CELL;
  const captureCampaignWhere: Prisma.VisibilityCaptureWhereInput = standingOnly
    ? { campaignId: null }
    : campaignFilter
      ? { campaignId: campaignFilter }
      : {};
  const base: Prisma.VisibilityCaptureWhereInput = campaignFilter
    ? { clientId, windowKey: { in: scope.readWindows }, ...captureCampaignWhere }
    : { clientId, windowKey: { in: scope.readWindows } };
  // Portal go-live = the earliest capture with no imported (old-app) photo. Windows before it are old-app history,
  // which only holds approved visits -> no "Missed" for them (shared helper, also used by the dashboards).
  const goLive = await visibilityPortalGoLive(prisma, clientId);
  // Per-tenant outlet-type display names (Bajaj SSS→"RLP"); empty for Deoleo ⇒ the global name, unchanged.
  const typeDisplay = await loadOutletTypeDisplayNamesByCode(prisma, clientId);

  // ── Photo links: the tenant's primary portal host ──
  const domainRows = await prisma.clientDomain.findMany({ where: { clientId }, select: { domain: true, isPrimary: true } });
  const picked = pickTenantDomain(Array.isArray(domainRows) ? domainRows : [], clientId);
  const linkFor = (key: string) =>
    tenantPortalLink({
      callerOrigin: params.requestOrigin ?? '',
      tenantPrimaryDomain: picked.domain,
      clientId,
      path: visibilityPhotoPath(key),
    });
  /** Per-sheet link writer: real hyperlinks up to the Excel limit, then the URL as text (counted for About). */
  const linkWriter = () => {
    let links = 0;
    let asText = 0;
    return {
      cell(key: string): XlsxCell {
        const target = linkFor(key);
        if (links < VISIBILITY_LINK_LIMIT.perSheet) {
          links++;
          return { __hyperlink: true, text: 'Open photo', target };
        }
        asText++;
        return target;
      },
      get asText() {
        return asText;
      },
    };
  };
  const mainLinks = linkWriter();
  const historyLinks = linkWriter();
  const linkHost = (() => {
    try {
      return new URL(linkFor('x')).host;
    } catch {
      return '';
    }
  })();

  // ── Column plan: CAMERA fields of the form versions in scope, ordered by the current form ──
  const schemaByVersion = new Map<number, Schema>();
  const loadVersions = async (versions: number[]) => {
    const missing = [...new Set(versions)].filter((v) => !schemaByVersion.has(v));
    if (missing.length === 0) return;
    const snaps = await prisma.visibilityFormVersion.findMany({
      where: { clientId, version: { in: missing } },
      select: { version: true, formSchema: true },
    });
    for (const v of missing) schemaByVersion.set(v, undefined);
    for (const s of snaps) schemaByVersion.set(s.version, s.formSchema as unknown as Schema);
  };
  // Campaigns on: a capture taken under a campaign stores the CAMPAIGN form's version (VisibilityCampaignFormVersion,
  // per campaign) — never look it up in the tenant form versions. Keyed "<campaignId>:<version>".
  const campaignSchemaByKey = new Map<string, Schema>();
  const campaignKey = campaignFormKey;
  const loadCampaignVersions = async (pairs: Array<{ campaignId: string; version: number }>) => {
    const missing = pairs.filter((p) => !campaignSchemaByKey.has(campaignKey(p.campaignId, p.version)));
    if (missing.length === 0) return;
    const snaps = await loadCampaignFormSchemas(prisma, clientId, missing);
    for (const p of missing) campaignSchemaByKey.set(campaignKey(p.campaignId, p.version), undefined);
    for (const [k, s] of snaps) campaignSchemaByKey.set(k, s as unknown as Schema);
  };
  /** The form a capture / submission was validated against (tenant form unless taken under a campaign). */
  const schemaOf = (campaignId: string | null | undefined, version: number): Schema =>
    streamed && campaignId ? campaignSchemaByKey.get(campaignKey(campaignId, version)) : schemaByVersion.get(version);

  const usedVersions = (
    await prisma.visibilityCapture.findMany({
      where: streamed ? { AND: [base, { campaignId: null }] } : base,
      distinct: ['formVersion'],
      select: { formVersion: true },
    })
  ).map((r) => r.formVersion);
  await loadVersions(usedVersions);
  const usedCampaignForms = streamed
    ? (
        await prisma.visibilityCapture.findMany({
          where: { AND: [base, { campaignId: { not: null } }] },
          distinct: ['campaignId', 'formVersion'],
          select: { campaignId: true, formVersion: true },
        })
      ).map((r) => ({ campaignId: r.campaignId as string, version: r.formVersion }))
    : [];
  await loadCampaignVersions(usedCampaignForms);
  const currentForm = await prisma.visibilityForm.findUnique({ where: { clientId }, select: { formSchema: true } });
  const columns = planPhotoColumns(
    (currentForm?.formSchema ?? undefined) as unknown as Schema,
    [
      ...[...usedVersions].sort((a, b) => b - a).map((v) => schemaByVersion.get(v)),
      // Campaign forms start as a copy of the tenant form (same field ids → same columns); a photo added on a campaign
      // form gets its own column group after the tenant form's.
      ...[...usedCampaignForms]
        .sort((a, b) => b.version - a.version)
        .map((p) => campaignSchemaByKey.get(campaignKey(p.campaignId, p.version))),
    ],
  );
  const labelByField = new Map(columns.map((c) => [c.fieldId, c.label]));

  const people = await loadSalesDirectory(ctx);
  const users = userNameCache(ctx);
  const userRoles = userRoleCache(ctx); // read only when campaigns are on
  // D10 — Visibility Guide: loaded ONCE per export (pure resolve per row). null = no enabled guide → no column at all.
  // D-F3: only a PHOTO_APPROVAL tenant can have a guide (visibility ON is already enforced above), so any other tenant
  // never queries the guide tables. A FAILED load never fails the export: the column stays and every cell says
  // "Guide unavailable" (logged as an error) — never a silently missing column.
  let guide: Awaited<ReturnType<typeof loadEnabledGuide>> = null;
  let guideFailed = false;
  if ((await tenant.resolveVisibilityCaptureMode(clientId)) === 'PHOTO_APPROVAL') {
    try {
      guide = await loadEnabledGuide(prisma, clientId);
    } catch (err) {
      guideFailed = true;
      guideExportLogger.error(
        `Visibility guide read failed for client ${clientId} — "${VISIBILITY_EXPECTED_POSM_SUFFIX}" written as "${GUIDE_UNAVAILABLE_CELL}": ${(err as Error)?.message ?? err}`,
      );
    }
  }
  const withGuideColumn = !!guide || guideFailed;
  const photoSuffixes: readonly string[] = withGuideColumn ? VISIBILITY_PHOTO_SUFFIXES_WITH_GUIDE : VISIBILITY_PHOTO_SUFFIXES;

  // ── Sheet 1: Visibility ──
  // Approve-override column: only for a tenant with the switch ON (Deoleo + every other tenant: unchanged columns).
  const withOverrideColumn = cfg.allowApproveOverride === true;
  const headers = [
    ...(campaignsOn
      ? withCampaignCells<string>(VISIBILITY_REPORT_BASE_HEADERS, {
          campaign: VISIBILITY_CAMPAIGN_HEADER,
          role: VISIBILITY_REVIEWED_ROLE_HEADER,
          hold: VISIBILITY_HOLD_HEADERS,
        })
      : VISIBILITY_REPORT_BASE_HEADERS),
    ...(withOverrideColumn ? [VISIBILITY_OVERRIDE_HEADER] : []),
    ...columns.flatMap((c) => photoSuffixes.map((s) => `${c.label} – ${s}`)),
  ];
  const main = await out.addSheet('Visibility', headers);
  const statusCounts = new Map<string, number>();
  let importedCount = 0;
  const importedWindowsSeen = new Set<string>();
  const windowsSeen = new Set<string>();
  let after: { windowKey: string; outletCode: string; id: string } | null = null;

  for (;;) {
    const where: Prisma.VisibilityCaptureWhereInput = after
      ? {
          AND: [
            base,
            {
              OR: [
                { windowKey: { gt: after.windowKey } },
                { windowKey: after.windowKey, outletCode: { gt: after.outletCode } },
                { windowKey: after.windowKey, outletCode: after.outletCode, id: { gt: after.id } },
              ],
            },
          ],
        }
      : base;
    const captures = await prisma.visibilityCapture.findMany({
      where,
      select: {
        // Campaigns on ONLY: the stamped campaign + the hold columns (never selected for any other tenant).
        // Switched-off tenant with past campaign periods: only the stream (campaign form lookup — no campaign column).
        ...(campaignsOn
          ? { campaignId: true, holdAt: true, holdByUserId: true, holdReason: true }
          : streamed
            ? { campaignId: true }
            : {}),
        id: true,
        outletId: true,
        outletCode: true,
        outletName: true,
        windowKey: true,
        status: true,
        geoFenceOk: true,
        distanceMeters: true,
        captureAccuracy: true,
        capturedAt: true,
        receivedAt: true,
        rejectionReasonCode: true,
        rejectionReason: true,
        formValues: true,
        formVersion: true,
        currentVersion: true,
        photoReviews: true,
        approvedByUserId: true,
        reviewedAt: true,
        submittedBySalesUserId: true,
        outlet: {
          select: {
            name: true,
            city: true,
            state: true,
            programName: true,
            programCategory: true,
            partnerId: true,
            latitude: true,
            longitude: true,
            outletType: { select: { code: true, name: true } },
          },
        },
      },
      orderBy: [{ windowKey: 'asc' }, { outletCode: 'asc' }, { id: 'asc' }],
      take: BATCH1_PAGE_SIZE,
    });
    if (captures.length === 0) break;
    const last = captures[captures.length - 1];
    after = { windowKey: last.windowKey, outletCode: last.outletCode, id: last.id };

    const campCols = (c: (typeof captures)[number]) => c as unknown as CampaignCaptureCols;
    if (streamed) {
      await loadVersions(captures.filter((c) => !campCols(c).campaignId).map((c) => c.formVersion));
      await loadCampaignVersions(
        captures
          .filter((c) => !!campCols(c).campaignId)
          .map((c) => ({ campaignId: campCols(c).campaignId as string, version: c.formVersion })),
      );
    } else {
      await loadVersions(captures.map((c) => c.formVersion));
    }
    // Campaign tenants: the duplicate cell names where the photo was used before (outlet · stream · window).
    const dupSources = streamed
      ? await duplicateSourcesByCapture(ctx, captures.map((c) => c.id), (id) => campaignCell(id))
      : null;
    const dup = dupSources ? new Set(dupSources.keys()) : await duplicateCaptureIds(ctx, captures.map((c) => c.id));
    const refByPartner = outletMasterGeo
      ? new Map<string, { lat: number; lng: number }>()
      : await referenceGeoByPartnerId(ctx, captures.map((c) => c.outlet?.partnerId ?? ''));
    const reviewsById = new Map(captures.map((c) => [c.id, readPhotoReviews(c.photoReviews)]));
    // Approve-override (switch ON only): ONE batched read per page — the override-marked approval events of these
    // captures (indexed by captureId); "Yes" when one belongs to the capture's CURRENT version and it is APPROVED.
    const overrideVersions = new Set<string>();
    if (withOverrideColumn) {
      const evs = await prisma.visibilityReviewEvent.findMany({
        where: {
          clientId,
          captureId: { in: captures.map((c) => c.id) },
          reasonCode: APPROVE_OVERRIDE_REASON_CODE,
          action: { in: ['CAPTURE_APPROVED_ALL', 'PHOTO_APPROVED'] },
        },
        select: { captureId: true, version: true },
      });
      for (const e of evs ?? []) overrideVersions.add(`${e.captureId}:${e.version}`);
    }
    await users.load(
      captures.flatMap((c) => [
        c.approvedByUserId,
        ...Object.values(reviewsById.get(c.id) ?? {}).map((r) => r.reviewedByUserId),
        ...(campaignsOn ? [campCols(c).holdByUserId] : []),
      ]),
    );
    // Campaigns on ONLY — "Reviewed by role": ONE batched read per page of the decision events of these captures (their
    // actorRole, recorded from visibility campaigns onwards); older events have no role → the reviewer's user role.
    const decisionRoles = new Map<string, string>(); // `${captureId}:${version}:${actorUserId}` → actorRole (latest)
    if (campaignsOn) {
      const evs = await prisma.visibilityReviewEvent.findMany({
        where: { clientId, captureId: { in: captures.map((c) => c.id) }, action: { in: [...DECISION_ACTIONS] } },
        select: { captureId: true, version: true, actorUserId: true, actorRole: true, createdAt: true },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });
      for (const e of evs ?? []) {
        if (e.actorUserId && e.actorRole) decisionRoles.set(`${e.captureId}:${e.version}:${e.actorUserId}`, e.actorRole);
      }
      await userRoles.load(
        captures.flatMap((c) => [c.approvedByUserId, ...Object.values(reviewsById.get(c.id) ?? {}).map((r) => r.reviewedByUserId)]),
      );
    }

    for (const c of captures) {
      const values = asValues(c.formValues);
      const schema = schemaOf(streamed ? campCols(c).campaignId : null, c.formVersion);
      const fieldById = new Map(cameraFields(schema).map((f) => [f.id, f]));
      const evalValues = { ...values, ...outletContextValues({ programCategory: c.outlet?.programCategory, programName: c.outlet?.programName }) };
      const reviews = reviewsById.get(c.id) ?? {};
      const imported = isImportedVisibilityCapture(values);
      if (imported) {
        importedCount++;
        importedWindowsSeen.add(c.windowKey);
      }
      windowsSeen.add(c.windowKey);
      // A re-take / rejection left when its window closed can no longer be resubmitted -> "Not approved — window closed"
      // (the report screen's rule, visibility-metrics plainStatusOf).
      // Campaigns on: a capture waiting for review that an auditor put on hold reads "On hold" (it stays SUBMITTED).
      const statusWord =
        campaignsOn && c.status === 'SUBMITTED' && campCols(c).holdAt
          ? VISIBILITY_ON_HOLD_STATUS
          : visibilityStatusWords(c.status, { windowClosed: windowClosedSafe(c.windowKey, ctx.now, freq) });
      statusCounts.set(statusWord, (statusCounts.get(statusWord) ?? 0) + 1);
      // Review info must belong to the CURRENT version: a review older than this version's submission is a decision
      // carried forward from an earlier version (re-take flow) — never shown as the visit's reviewer.
      const submittedAtMs = c.receivedAt.getTime();
      const isFresh = (iso: string | Date | null | undefined) => {
        if (imported) return true;
        const t = iso instanceof Date ? iso.getTime() : iso ? Date.parse(iso) : NaN;
        return !(Number.isFinite(t) && t < submittedAtMs);
      };
      const capturedReviewer = c.status !== 'SUBMITTED' && isFresh(c.reviewedAt);

      // Per-photo fence policy for this outlet.
      const policy = outletMasterGeo
        ? outletMasterFencePolicy({ latitude: c.outlet?.latitude, longitude: c.outlet?.longitude })
        : null;
      const ref = !outletMasterGeo && c.outlet?.partnerId ? refByPartner.get(c.outlet.partnerId) ?? null : null;
      const photoLocation = (f: FormField | undefined, geo: ReturnType<typeof readMediaValue>['geo']): string => {
        if (imported && !geo) return 'Not recorded (old app)';
        if (policy) {
          if (f?.geoFenceRequired !== true) return '';
          if (!geo) return locationWords('unverifiable');
          const { status } = classifyPhotoFence(geo, policy);
          const nullIsland = geo.lat === 0 && geo.lng === 0;
          const d = policy.reference && !nullIsland ? haversineMeters(geo, policy.reference) : null;
          return locationWords(status, d, num(geo.accuracy));
        }
        if (!geo) return '';
        const status: PhotoFenceStatus = evaluatePhotoFence(geo, ref, radiusMeters);
        return locationWords(status, ref ? haversineMeters(geo, ref) : null, num(geo.accuracy));
      };

      // D10: what the guide expected for this capture — its OWN month, the outlet's live state / programme, and the
      // photos that apply to this capture (visible AND required-or-present, form order). Display only.
      const guideMonth = c.windowKey.slice(0, 7);
      const guideRes =
        guide && isGuideMonth(guideMonth)
          ? resolveGuideFor(
              guide,
              { state: c.outlet?.state ?? null, programName: c.outlet?.programName ?? null, programCategory: c.outlet?.programCategory ?? null },
              guideMonth,
              guidePhotoFields(schema, evalValues, values),
            )
          : null;
      const expectedCell = (fieldId: string, applies: boolean): XlsxCell[] => {
        if (guideFailed) return [GUIDE_UNAVAILABLE_CELL];
        if (!guide) return [];
        // D-F8: a malformed windowKey → say why instead of a bare "No guide yet".
        return [guideRes ? expectedPosmCellText(guideRes, fieldId, applies) : GUIDE_MONTH_UNKNOWN_CELL];
      };

      const rejectedParts: string[] = [];
      const photoCells: XlsxCell[] = [];
      for (const col of columns) {
        const f = fieldById.get(col.fieldId);
        const media = readMediaValue(values[col.fieldId]);
        if (!media.key) {
          // No photo → it applies only when it is VISIBLE AND REQUIRED at this outlet — the guide's / review gate's
          // own rule (applicableCameraFields: visible AND (required OR present)). A hidden slot, or a visible one whose
          // requiredWhen is false here (e.g. Photo 2 `requiredWhen __subProgram__ in [Privilege, TOT]` at an Elite
          // outlet) or a plain optional slot left empty, reads "Not applicable" — in the Photo, Decision AND Location
          // cells alike (one rule), so a blank Photo / Decision always means "a REQUIRED photo is missing" (legend).
          const applies = !!f && evaluateVisibleWhen(f, evalValues) && isFieldRequired(f, evalValues);
          const na = applies ? '' : 'Not applicable';
          photoCells.push(na, ...expectedCell(col.fieldId, applies), na, '', '', '', na);
          continue;
        }
        const r = reviews[col.fieldId];
        let decision = 'Pending';
        let reason = '';
        let by = '';
        let on = '';
        if (r) {
          decision = decisionWord(r.status);
          if (r.status === 'APPROVED' && !isFresh(r.reviewedAt)) decision = 'Approved (earlier version)';
          if (r.status === 'REJECTED') reason = reasonText(r.reason, r.reasonCode);
          by = users.name(r.reviewedByUserId);
          on = istHumanDateTime(r.reviewedAt);
        } else if (c.status === 'APPROVED' || c.status === 'REJECTED') {
          // Whole-capture decision without a per-photo entry (imported history / pre-per-photo reviews).
          decision = c.status === 'APPROVED' ? 'Approved' : 'Rejected';
          if (c.status === 'REJECTED') reason = reasonText(c.rejectionReason, c.rejectionReasonCode);
          by = users.name(c.approvedByUserId);
          on = istHumanDateTime(c.reviewedAt);
        }
        if (decision === 'Rejected') rejectedParts.push(`${col.label}: ${reason || 'no reason given'}`);
        photoCells.push(mainLinks.cell(media.key), ...expectedCell(col.fieldId, true), decision, reason, by, on, photoLocation(f, media.geo));
      }

      // Capture-level reviewer = the latest per-photo review OF THIS VERSION, else the whole-capture reviewer.
      const lr = latestReview(Object.fromEntries(Object.entries(reviews).filter(([, r]) => isFresh(r.reviewedAt))));
      const reviewedBy = lr ? users.name(lr.reviewedByUserId) : capturedReviewer ? users.name(c.approvedByUserId) : '';
      const reviewedOn = lr ? istHumanDateTime(lr.reviewedAt) : capturedReviewer ? istHumanDateTime(c.reviewedAt) : '';

      let remark = '';
      if (c.status === 'REJECTED' && (c.rejectionReason || c.rejectionReasonCode)) {
        const label = reasonCodeLabel(c.rejectionReasonCode);
        const text = (c.rejectionReason ?? '').trim();
        remark = label && text ? `${label}: ${text}` : label || text;
      } else if (rejectedParts.length > 0) {
        remark = `Re-take needed: ${rejectedParts.join('; ')}`;
      }

      const distance = num(c.distanceMeters);
      const accuracy = num(c.captureAccuracy);
      const location =
        imported && c.geoFenceOk === null && distance == null
          ? 'Not recorded (old app)'
          : locationWords(c.geoFenceOk === null ? 'unverifiable' : c.geoFenceOk ? 'inside' : 'outside', distance, accuracy);
      const rep = people.person(c.submittedBySalesUserId);

      const fixedCells: XlsxCell[] = [
        c.outletCode,
        c.outlet?.name ?? c.outletName,
        c.outlet?.outletType ? labelForCode(typeDisplay, c.outlet.outletType.code, c.outlet.outletType.name ?? '') : '',
        c.outlet?.programName ?? '',
        c.outlet?.programCategory ?? '',
        c.outlet?.city ?? '',
        c.outlet?.state ?? '',
        c.windowKey,
        imported ? SOURCE_IMPORTED : SOURCE_PORTAL,
        statusWord,
        rep.name,
        rep.code,
        rep.designation,
        people.manager(c.submittedBySalesUserId),
        // Never a silent blank: a portal capture with no phone capture time reads "Not recorded".
        c.capturedAt ? istHumanDateTime(c.capturedAt) : imported ? 'Not recorded (old app)' : 'Not recorded',
        istHumanDateTime(c.receivedAt),
        Math.max((c.currentVersion ?? 1) - 1, 0),
        location,
        dupSources ? duplicateCellWithSources(dupSources.get(c.id)) : dup.has(c.id) ? 'Yes' : 'No',
        reviewedBy,
        reviewedOn,
        remark,
      ];
      let rowCells: XlsxCell[] = fixedCells;
      if (campaignsOn) {
        const cc = campCols(c);
        const reviewerId = lr ? lr.reviewedByUserId : capturedReviewer ? c.approvedByUserId : null;
        const role = reviewerId
          ? reviewerRoleWords(decisionRoles.get(`${c.id}:${c.currentVersion}:${reviewerId}`) ?? userRoles.role(reviewerId))
          : '';
        // Hold cells only while the capture IS on hold (a decision / re-take clears the hold columns).
        const held = c.status === 'SUBMITTED' && !!cc.holdAt;
        rowCells = withCampaignCells<XlsxCell>(fixedCells, {
          campaign: campaignCell(cc.campaignId),
          role,
          hold: held
            ? [users.name(cc.holdByUserId), istHumanDateTime(cc.holdAt as Date), cc.holdReason ?? '']
            : ['', '', ''],
        });
      }

      await main.addRow([
        ...rowCells,
        ...(withOverrideColumn
          ? [c.status === 'APPROVED' && overrideVersions.has(`${c.id}:${c.currentVersion}`) ? 'Yes' : '']
          : []),
        ...photoCells,
      ]);
    }
    if (captures.length < BATCH1_PAGE_SIZE) break;
  }
  const mainRows = main.rowCount;

  // ── Sheet 2: Review history (one row per submitted version per photo) ──
  const history = await out.addSheet('Review history', VISIBILITY_HISTORY_HEADERS);
  const subBase: Prisma.VisibilityCaptureSubmissionWhereInput = campaignFilter
    ? { clientId, windowKey: { in: scope.readWindows }, capture: captureCampaignWhere }
    : { clientId, windowKey: { in: scope.readWindows } };
  let subAfter: { windowKey: string; captureId: string; version: number } | null = null;
  for (;;) {
    const subs = await prisma.visibilityCaptureSubmission.findMany({
      where: subAfter
        ? {
            AND: [
              subBase,
              {
                OR: [
                  { windowKey: { gt: subAfter.windowKey } },
                  { windowKey: subAfter.windowKey, captureId: { gt: subAfter.captureId } },
                  { windowKey: subAfter.windowKey, captureId: subAfter.captureId, version: { gt: subAfter.version } },
                ],
              },
            ],
          }
        : subBase,
      select: {
        // Campaigns on ONLY: the campaign the version was submitted under (its form version is the campaign form's).
        ...(streamed ? { campaignId: true } : {}),
        captureId: true,
        windowKey: true,
        version: true,
        formValues: true,
        photoReviews: true,
        formVersion: true,
        createdAt: true,
        capture: {
          select: {
            outletCode: true,
            outletName: true,
            outlet: { select: { name: true } },
            currentVersion: true,
            status: true,
            approvedByUserId: true,
            reviewedAt: true,
            rejectionReason: true,
            rejectionReasonCode: true,
          },
        },
      },
      orderBy: [{ windowKey: 'asc' }, { captureId: 'asc' }, { version: 'asc' }],
      take: BATCH1_PAGE_SIZE,
    });
    if (subs.length === 0) break;
    const lastSub = subs[subs.length - 1];
    subAfter = { windowKey: lastSub.windowKey, captureId: lastSub.captureId, version: lastSub.version };
    const subCampaign = (s: (typeof subs)[number]) => (s as unknown as { campaignId?: string | null }).campaignId ?? null;
    if (streamed) {
      await loadVersions(subs.filter((s) => !subCampaign(s)).map((s) => s.formVersion));
      await loadCampaignVersions(
        subs.filter((s) => !!subCampaign(s)).map((s) => ({ campaignId: subCampaign(s) as string, version: s.formVersion })),
      );
    } else {
      await loadVersions(subs.map((s) => s.formVersion));
    }
    const snapById: Array<Record<string, PhotoReview>> = subs.map((s) => readPhotoReviews(s.photoReviews));
    await users.load(
      subs.flatMap((s, i) => [s.capture?.approvedByUserId, ...Object.values(snapById[i]).map((r) => r.reviewedByUserId)]),
    );
    for (let i = 0; i < subs.length; i++) {
      const s = subs[i];
      const values = asValues(s.formValues);
      const snap = snapById[i];
      const isCurrent = s.capture?.currentVersion === s.version;
      for (const f of cameraFields(schemaOf(streamed ? subCampaign(s) : null, s.formVersion))) {
        const media = readMediaValue(values[f.id]);
        if (!media.key) continue;
        const r = snap[f.id];
        let decision = 'Pending';
        let reason = '';
        let by = '';
        let on = '';
        if (r) {
          decision = decisionWord(r.status);
          if (r.status === 'REJECTED') reason = reasonText(r.reason, r.reasonCode);
          by = users.name(r.reviewedByUserId);
          on = istHumanDateTime(r.reviewedAt);
        } else if (isCurrent && (s.capture?.status === 'APPROVED' || s.capture?.status === 'REJECTED')) {
          decision = s.capture.status === 'APPROVED' ? 'Approved' : 'Rejected';
          if (s.capture.status === 'REJECTED') reason = reasonText(s.capture.rejectionReason, s.capture.rejectionReasonCode);
          by = users.name(s.capture.approvedByUserId);
          on = istHumanDateTime(s.capture.reviewedAt);
        } else if (!isCurrent) {
          decision = 'Not recorded';
        }
        await history.addRow([
          s.capture?.outletCode ?? '',
          s.capture?.outlet?.name ?? s.capture?.outletName ?? '',
          s.windowKey,
          s.version,
          istHumanDateTime(s.createdAt),
          labelByField.get(f.id) ?? f.label ?? f.id,
          historyLinks.cell(media.key),
          decision,
          reason,
          by,
          on,
        ]);
      }
    }
    if (subs.length < BATCH1_PAGE_SIZE) break;
  }
  const historyRows = history.rowCount;

  // ── Sheet 3: Not captured (in-scope outlets × expected windows with no capture) ──
  // Campaigns on: a "Campaign" column after "State" (the outlet's live campaign for the window's month).
  const ncStateIdx = VISIBILITY_NOT_CAPTURED_HEADERS.indexOf('State');
  const withNcCampaign = <T>(cells: readonly T[], campaign: T): T[] =>
    campaignsOn ? [...cells.slice(0, ncStateIdx + 1), campaign, ...cells.slice(ncStateIdx + 1)] : [...cells];
  const notCaptured = await out.addSheet(
    'Not captured',
    campaignsOn ? withNcCampaign<string>(VISIBILITY_NOT_CAPTURED_HEADERS, VISIBILITY_CAMPAIGN_HEADER) : VISIBILITY_NOT_CAPTURED_HEADERS,
  );
  // Per expected window: 'old' = entirely before the portal go-live (or, with no portal capture yet, a month holding
  // imported history) -> one "Not tracked" row; 'part-old' = it holds imported captures or began before go-live ->
  // outlets are listed, but a CLOSED one reads PART_OLD_APP_STATUS instead of "Missed"; else normal.
  const expectedAll = expectedWindowsFor(params, scope.month, freq);
  const windowInfo = new Map(
    expectedAll.map((w) => {
      const range = windowRangeUtc(w, freq);
      // The shared per-window rule (visibility-portal-go-live) — the report screen classifies the same way.
      const cls = classifyWindowAgainstGoLive(range, goLive, {
        windowHoldsImported: importedWindowsSeen.has(w),
        scopeHoldsImported: importedCount > 0,
      });
      return [w, { ...range, phase: windowPhase(w, freq, ctx.now), old: cls === 'old', partOld: cls === 'part-old' }] as const;
    }),
  );
  const oldWindows = expectedAll.filter((w) => windowInfo.get(w)!.old);
  const expectedWindows = expectedAll.filter((w) => !windowInfo.get(w)!.old);
  const notTracked = oldWindows.length > 0 && expectedWindows.length === 0;
  const earlierFreqWindows = [...windowsSeen, ...(params.windowKey ? [params.windowKey] : [])]
    .filter((w, i, a) => a.indexOf(w) === i && !isWindowInFrequency(w, freq))
    .sort();
  let notYet = 0;
  let missed = 0;
  let notStarted = 0;
  let partOldCount = 0;
  for (const w of oldWindows) {
    await notCaptured.addRow(
      withNcCampaign<XlsxCell>([NOT_TRACKED_MESSAGE, '', '', '', '', '', '', '', '', '', w, VISIBILITY_WORDS.NOT_TRACKED], ''),
    );
  }
  let noKycDateOutlets = 0;
  /**
   * One pass over an outlet universe for window `w`, writing a row per missing visit. `stream`:
   *   - 'all'      — Bajaj / every tenant without campaign scope information: any capture of the outlet-window counts
   *                  (exactly today's queries and rows);
   *   - 'standing' — the STANDING stream: only a capture with campaignId NULL counts; Campaign cell "Standing";
   *   - 'campaign' — the CAMPAIGN streams: one expected visit per live membership of the window's month (optionally one
   *                  campaign); only a capture of THAT campaign counts; Campaign cell = the campaign's name.
   */
  const notCapturedPass = async (
    w: string,
    info: { phase: string; partOld: boolean },
    inScope: Prisma.OutletWhereInput,
    stream: 'all' | 'standing' | 'campaign',
  ) => {
    const windowMonth = w.slice(0, 7);
    let oAfter: { outletCode: string; id: string } | null = null;
      for (;;) {
        const outlets = await prisma.outlet.findMany({
          where: oAfter
            ? {
                AND: [
                  inScope,
                  { OR: [{ outletCode: { gt: oAfter.outletCode } }, { outletCode: oAfter.outletCode, id: { gt: oAfter.id } }] },
                ],
              }
            : inScope,
          select: {
            id: true,
            outletCode: true,
            name: true,
            city: true,
            state: true,
            programName: true,
            programCategory: true,
            outletType: { select: { code: true, name: true } },
          },
          orderBy: [{ outletCode: 'asc' }, { id: 'asc' }],
          take: BATCH1_PAGE_SIZE,
        });
        if (outlets.length === 0) break;
        const lastO = outlets[outlets.length - 1];
        oAfter = { outletCode: lastO.outletCode, id: lastO.id };
        const ids = outlets.map((o) => o.id);
        // Captures that fill a visit: 'all' → any capture (today's query); 'standing' → campaignId NULL only;
        // 'campaign' → campaign captures, matched per (outlet, campaign) below.
        const have = await prisma.visibilityCapture.findMany({
          where:
            stream === 'all'
              ? { clientId, outletId: { in: ids }, windowKey: { in: [w] } }
              : stream === 'standing'
                ? { clientId, outletId: { in: ids }, windowKey: { in: [w] }, campaignId: null }
                : { clientId, outletId: { in: ids }, windowKey: { in: [w] }, campaignId: { not: null } },
          select: stream === 'campaign' ? { outletId: true, windowKey: true, campaignId: true } : { outletId: true, windowKey: true },
        });
        const haveSet = new Set(
          have.map((h) =>
            stream === 'campaign' ? `${h.outletId}|${(h as { campaignId?: string | null }).campaignId ?? ''}` : h.outletId,
          ),
        );
        // CAMPAIGN streams: every live membership of the window's month of these outlets (one read per page) — each is
        // one expected visit. (A page's outlets were chosen by "has such a membership", so each has ≥ 1.)
        const streamsByOutlet = new Map<string, Array<string | null>>();
        if (stream === 'campaign') {
          const ms = await prisma.visibilityCampaignOutlet.findMany({
            where: {
              clientId,
              outletId: { in: ids },
              ...visibilityCampaignDueMembershipWhere(cfg, windowMonth),
              ...(campaignFilter ? { campaignId: campaignFilter } : {}),
            },
            select: { outletId: true, campaignId: true },
            orderBy: [{ addedAt: 'asc' }, { id: 'asc' }],
          });
          for (const m of ms ?? []) {
            const list = streamsByOutlet.get(m.outletId) ?? [];
            if (!list.includes(m.campaignId)) list.push(m.campaignId);
            streamsByOutlet.set(m.outletId, list);
          }
        }
        const expectedOf = (outletId: string): Array<string | null> =>
          stream === 'campaign' ? streamsByOutlet.get(outletId) ?? [] : [null];
        const isCaptured = (outletId: string, s: string | null) =>
          stream === 'campaign' ? haveSet.has(`${outletId}|${s ?? ''}`) : haveSet.has(outletId);
        // Only ACTIVE, non-deleted reps.
        const assignments = await prisma.salesUserAssignment.findMany({
          where: { unassignedAt: null, outletId: { in: ids }, salesUser: { clientId, deletedAt: null, isActive: true } },
          select: { outletId: true, salesUserId: true },
          orderBy: [{ assignedAt: 'desc' }, { id: 'asc' }],
        });
        const repsByOutlet = new Map<string, string[]>();
        for (const a of assignments) {
          if (!a.outletId) continue;
          const list = repsByOutlet.get(a.outletId) ?? [];
          if (!list.includes(a.salesUserId)) list.push(a.salesUserId);
          repsByOutlet.set(a.outletId, list);
        }
        // One row per expected visit (outlet × stream) with no capture in that stream.
        const missing = outlets.flatMap((o) => expectedOf(o.id).filter((s) => !isCaptured(o.id, s)).map((s) => ({ o, s })));
        for (const { o, s } of missing) {
          const reps = repsByOutlet.get(o.id) ?? [];
          const repPeople = reps.map((id) => people.person(id));
          const managers = [...new Set(reps.map((id) => people.manager(id)).filter(Boolean))];
          let status: string;
          if (info.phase === 'closed' && info.partOld) {
            status = PART_OLD_APP_STATUS;
            partOldCount++;
          } else if (info.phase === 'closed') {
            status = VISIBILITY_WORDS.MISSED;
            missed++;
          } else if (info.phase === 'open') {
            status = VISIBILITY_WORDS.NOT_CAPTURED;
            notYet++;
          } else {
            status = VISIBILITY_WORDS.NOT_STARTED;
            notStarted++;
          }
          await notCaptured.addRow(
            withNcCampaign<XlsxCell>(
              [
                o.outletCode,
                o.name,
                o.outletType ? labelForCode(typeDisplay, o.outletType.code, o.outletType.name ?? '') : '',
                o.programName ?? '',
                o.programCategory ?? '',
                o.city ?? '',
                o.state ?? '',
                repPeople.map((p) => p.name).filter(Boolean).join(', '),
                repPeople.map((p) => p.code).filter(Boolean).join(', '),
                managers.join(', '),
                w,
                status,
              ],
              campaignsOn ? campaignCell(s) : '',
            ),
          );
        }
        if (outlets.length < BATCH1_PAGE_SIZE) break;
      }
  };

  if (expectedWindows.length > 0) {
    // Per window, THE per-window universe (visibilityWindowUniverseWhere — the report screen uses the same call): a
    // CLOSED window = outlets that existed, were active and KYC-approved during it; an open / not-started window =
    // today's in-scope outlets. Outlet type / programme are today's values (their history is not kept).
    for (const w of expectedWindows) {
      const info = windowInfo.get(w)!;
      const window = { start: info.start, end: info.end, closed: info.phase === 'closed' };
      const windowMonth = w.slice(0, 7);
      // `cfg` is the tenant's FULL effective config (incl. the campaign periods), so a campaign month's universe is
      // standing ∪ the outlets in a live campaign for the window's month (the scope helper's additive clause).
      const universe = visibilityWindowUniverseWhere(clientId, cfg, window);
      if (!streamed) {
        // Bajaj / every tenant without campaign scope information: exactly today's single pass.
        if (cfg.outletScope.length === 0) continue;
        if (info.phase === 'closed') {
          noKycDateOutlets = Math.max(
            noKycDateOutlets,
            await prisma.outlet.count({ where: { AND: [universe, VISIBILITY_NO_KYC_DATE_WHERE] } }),
          );
        }
        await notCapturedPass(w, info, universe, 'all');
        continue;
      }
      // CAPTURE STREAMS: the standing stream (standing universe ↔ standing captures) and, in a campaign month, the
      // campaign streams (universe outlets with a live membership of the month [of the filtered campaign] ↔ that
      // campaign's captures). A standing outlet also in a campaign can be listed twice (once per stream).
      const standing = visibilityWindowUniverseWhere(clientId, withoutCampaignScope(cfg), window);
      const campaignScope: Prisma.OutletWhereInput | null =
        !standingOnly && campaignRuleApplies(cfg, windowMonth)
          ? {
              AND: [
                universe,
                {
                  visibilityCampaignOutlets: {
                    // DUE memberships (captured-only in a switch-off month — owner 2027-01-02).
                    some: { ...visibilityCampaignDueMembershipWhere(cfg, windowMonth), ...(campaignFilter ? { campaignId: campaignFilter } : {}) },
                  },
                },
              ],
            }
          : null;
      const wantStanding = !campaignFilter || standingOnly;
      if (info.phase === 'closed') {
        // "Outlets in this file with no KYC date": the union of the streams listed (an outlet in both counted once).
        const kycScope = wantStanding ? (campaignScope ? { OR: [standing, campaignScope] } : standing) : campaignScope;
        if (kycScope) {
          noKycDateOutlets = Math.max(
            noKycDateOutlets,
            await prisma.outlet.count({ where: { AND: [kycScope, VISIBILITY_NO_KYC_DATE_WHERE] } }),
          );
        }
      }
      if (wantStanding) await notCapturedPass(w, info, standing, 'standing');
      if (campaignScope) await notCapturedPass(w, info, campaignScope, 'campaign');
    }
  }

  // ── Sheet 4: About ──
  const about = await out.addSheet('About', ['Item', 'Details']);
  const scopeText = params.windowKey ? `Window ${params.windowKey} (${monthLabel(scope.month)})` : `${monthLabel(scope.month)} — every window of the month`;
  // Campaigns on ONLY (every other tenant: none of these rows exist).
  const campaignAboutRows = (rows: Array<[string, string]>): Array<[string, string]> => (campaignsOn ? rows : []);
  const aboutRows: Array<[string, string | number]> = [
    ['Report', 'Visibility (POSM) report'],
    [
      'Covers',
      standingOnly
        ? `${scopeText} — standing visits only (not the campaign visits)`
        : campaignFilter
          ? `${scopeText} — campaign "${campaignCell(campaignFilter)}" only`
          : scopeText,
    ],
    ['Generated on', `${istHumanDateTime(ctx.now)} (India time)`],
    ['Visits in the Visibility sheet', mainRows],
    ...VISIBILITY_STATUS_ORDER.map((w): [string, number] => [`  ${w}`, statusCounts.get(w) ?? 0]),
    ...(campaignsOn
      ? ([[`  ${VISIBILITY_ON_HOLD_STATUS}`, statusCounts.get(VISIBILITY_ON_HOLD_STATUS) ?? 0]] as Array<[string, number]>)
      : []),
    ['  of which imported from the old app', importedCount],
    ['Rows in the Review history sheet', historyRows],
    ...(notTracked
      ? ([['Not captured', 'Not tracked for this month (imported old-app history — see NOT CAPTURED below)']] as Array<[string, string]>)
      : ([
          ['Not captured yet (window still open)', notYet],
          ['Missed (window closed, no capture)', missed],
          ['No approved record (window partly on the old app)', partOldCount],
          ['Not started (window has not begun)', notStarted],
        ] as Array<[string, number]>)),
    ['', ''],
    ['STATUS', ''],
    ['Waiting for review', 'The rep has submitted the photos; nobody has decided on every photo yet.'],
    ...campaignAboutRows([[
      VISIBILITY_ON_HOLD_STATUS,
      'A Visibility Auditor put this visit on hold for head office with a reason (see "Held by", "Held on" and "Hold reason"). It is still waiting for review — only head office (a Client Admin) can approve or reject it now (Gifsy is view-only for this client). It is not counted as "Waiting for review" above.',
    ]]),
    ['Approved', 'Every required photo was approved. The visit counts as done for that window.'],
    ['Needs re-take', 'At least one photo was rejected and the window is still open. The rep must re-take it; the reason is in "Overall remark" and in the photo\'s own Reason column.'],
    ['Rejected', 'The whole visit was rejected by the reviewer and the window is still open. The rep must capture it again.'],
    [VISIBILITY_WORDS.CLOSED_NOT_APPROVED, 'Photos were sent back for a re-take, or the whole visit was rejected, and the window closed before a new capture. A closed window cannot be re-submitted, so this visit was not approved. It is final — not waiting on the rep.'],
    ['Not captured yet / Missed / Not started', 'Not captured sheet: an in-scope outlet with no visit for the window — "Not captured yet" while the window is open (India time), "Missed" once it has closed, "Not started" when the window has not begun yet.'],
    [VISIBILITY_WORDS.PART_OLD_APP, 'Not captured sheet: a closed window that was partly on the old app (it holds imported visits or began before this portal went live). The old app only sent approved visits, so the outlet may have been visited and not approved — it is not counted as Missed.'],
    ['', ''],
    ['COLUMNS', ''],
    ...campaignAboutRows([[
      VISIBILITY_CAMPAIGN_HEADER,
      `Which visit this is: the campaign name for a campaign visit, "${NO_CAMPAIGN_CELL}" for the normal (standing) visit. A standing outlet that is also in a campaign is captured twice that month — once as "${NO_CAMPAIGN_CELL}" and once for the campaign — so it can have two rows (Visibility and Not captured sheets alike).`,
    ]]),
    ['Source', `"${SOURCE_PORTAL}" = captured in this portal. "${SOURCE_IMPORTED}" = history brought over from the previous app (no rep, location or review history was recorded there).`],
    ['Captured by / Rep code / Rep designation', 'The sales rep who submitted the visit.'],
    ['Manager', 'The rep\'s first active manager up the reporting chain (vacant positions are skipped), shown as "Name (Designation)".'],
    ['Captured on / Submitted on', 'When the photo was taken on the phone / when it reached the server (India time). "Not recorded" = the phone sent no capture time ("Not recorded (old app)" for imported history).'],
    ['Re-takes', 'How many times the rep re-submitted this visit after a rejection.'],
    ['Location check', 'Whether the phone was inside the outlet\'s geo-fence: Inside fence / Outside fence / Unverifiable (no usable location), with the distance from the outlet and the phone\'s GPS accuracy.'],
    [
      'Duplicate photo',
      streamed
        ? '"Yes" when the same photo was also used on another visit — followed by where: the other visit\'s outlet code, its stream ("Standing" or the campaign name) and its window (first 3; "+N more").'
        : '"Yes" when the same photo was also used on another visit.',
    ],
    ['Reviewed by / Reviewed on', 'The person who made the latest review decision on the CURRENT version of this visit, and when (blank while the latest submission is still waiting for review).'],
    ...campaignAboutRows([[
      VISIBILITY_REVIEWED_ROLE_HEADER,
      'What kind of reviewer made that decision: Visibility Auditor (a client MIS user with auditor access), Head office (Client Admin), or Gifsy Admin / Gifsy Staff.',
    ]]),
    ['Overall remark', 'The reviewer\'s reason when the whole visit was rejected; otherwise each rejected photo with its reason.'],
    ...campaignAboutRows([[
      VISIBILITY_HOLD_HEADERS.join(' / '),
      'Only for a visit that is On hold right now: who put it on hold, when (India time) and why. Blank once head office or Gifsy approves or rejects it, or the rep re-takes it.',
    ]]),
    ['<Photo> – Photo', 'A clickable "Open photo" link (see PHOTO LINKS below). "Not applicable" = this photo was not required for the outlet. Blank = a required photo is missing.'],
    ...(withGuideColumn
      ? ([[
          `<Photo> – ${VISIBILITY_EXPECTED_POSM_SUFFIX}`,
          'What the Visibility Guide asked for in this photo in the visit\'s month, e.g. "Self Talker — ADHO"; "(or: …)" lists campaigns whose material can be photographed instead. Worked out from the outlet\'s CURRENT state, programme and sub-programme. "No guide yet …" = the guide has nothing for this outlet / month (the reason follows); "Not expected by the guide" = the guide asks for fewer photos; "Guide unavailable" = the guide could not be read when this file was made (generate it again later). Shown for reference only — it never changes a decision or a count.',
        ]] as Array<[string, string]>)
      : []),
    ['<Photo> – Decision', 'Approved / Rejected / Pending (not reviewed yet) / Approved (earlier version) (approved before the latest re-take and kept) / Not applicable (this photo was not required for the outlet). Blank = a required photo is missing.'],
    ['<Photo> – Reason / Reviewed by / Reviewed on', 'The rejection reason, who decided on this photo and when.'],
    ['<Photo> – Location', 'Where this photo was taken relative to the outlet\'s geo-fence. "Not applicable" = this photo was not required for the outlet.'],
    ['', ''],
    ['PHOTO LINKS', `Each link opens the photo in the portal${linkHost ? ` (${linkHost})` : ''}. You must be signed in with an account that may view visibility photos; if you are not signed in, the portal asks you to sign in and then opens the photo. The link never works for anyone outside the programme.`],
    ...(picked.note ? ([['Photo link address', picked.note]] as Array<[string, string]>) : []),
    ...(mainLinks.asText + historyLinks.asText > 0
      ? ([[
          'PHOTO LINK LIMIT',
          `Excel allows about 65,000 links per sheet. The first ${VISIBILITY_LINK_LIMIT.perSheet} photos of a sheet are clickable; the remaining ${mainLinks.asText} (Visibility) and ${historyLinks.asText} (Review history) show the full photo address as text — copy it into the browser. Export one window to get every link clickable.`,
        ]] as Array<[string, string]>)
      : []),
    ...campaignAboutRows([[
      'CAMPAIGNS',
      `This programme runs visibility campaigns. Every outlet in the normal visibility scope is captured once a month as usual ("${NO_CAMPAIGN_CELL}"). A campaign ADDS visits for its months: each outlet in a live campaign that month is captured once for the campaign, on the campaign's own photo form. A standing outlet that is also in a campaign is therefore captured twice that month — a "${NO_CAMPAIGN_CELL}" visit and a campaign visit — and each is counted, listed and missed on its own. An outlet that is only in a campaign (not in the normal scope) has only the campaign visit.${standingOnly ? ' This file covers the standing visits only.' : campaignFilter ? ` This file covers the campaign "${campaignCell(campaignFilter)}" only.` : ''} A Visibility Auditor can approve, reject or put a visit On hold; a held visit waits for head office.`,
    ]]),
    ['REVIEW HISTORY', 'One row per submitted version per photo, with the decision recorded on that version. "Not recorded" = an older version whose decision was not kept. Full who/when history for whole-visit rejections is recorded from the next release onwards.'],
    [
      'NOT CAPTURED',
      notTracked
        ? `This month is imported old-app history${goLive ? ` (the portal went live on ${istHumanDateTime(goLive)})` : ''}. The old app only sent approved visits, so missing visits cannot be told apart from rejected ones — the sheet is not filled for imported months.`
        : cfg.outletScope.length === 0 && !streamed
          ? 'No outlet types are in the Visibility scope yet, so no outlet is listed as not captured.'
          : `Outlets in the Visibility scope (same rule as the report screen), per window: a closed window lists outlets that existed then — created before the window ended, not deactivated before it began, and KYC-approved before it ended; an open window lists today's in-scope outlets. Outlet type and programme are today's values. Only active assigned reps are shown. ${VISIBILITY_KYC_DATE_FALLBACK_NOTE}${noKycDateOutlets > 0 ? ` (${noKycDateOutlets} outlet${noKycDateOutlets === 1 ? '' : 's'} in this file had no KYC approval date.)` : ''}${goLive ? ` This portal went live on ${istHumanDateTime(goLive)}; earlier windows are old-app history.` : ''}${oldWindows.length ? ` Not tracked (old app only): ${oldWindows.join(', ')}.` : ''}`,
    ],
    ...(earlierFreqWindows.length
      ? ([[
          'EARLIER FREQUENCY',
          `${earlierFreqWindows.join(', ')} ${earlierFreqWindows.length === 1 ? 'is a window' : 'are windows'} from an earlier capture frequency (the programme now captures ${freq === 1 ? 'once' : `${freq} times`} a month). Their visits are listed, but their dates and missing-outlet list are not available, so they have no rows on the Not captured sheet.`,
        ]] as Array<[string, string]>)
      : []),
  ];
  for (const r of aboutRows) await about.addRow(r);

  return { rowCount: mainRows + historyRows + notCaptured.rowCount };
}

/**
 * Heavy rule: one window → light (streamed now); a whole month (the default) → Downloads page (Bajaj ~6.5k outlets ×
 * windows + history + not-captured). Access mirrors the endpoint: @Roles('GIFSY_ADMIN', 'CLIENT_ADMIN') +
 * @RequirePermission('visibility:read'); the Visibility master switch is checked by the endpoint and again in run.
 */
export const VISIBILITY_CAPTURES_KIND: ExportKindDef<VisibilityCapturesParams> = {
  kind: 'visibility-captures',
  label: 'Visibility report',
  access: { roles: ['GIFSY_ADMIN', 'CLIENT_ADMIN'], permission: 'visibility:read' },
  parseParams(raw) {
    const r = rawObject(raw);
    const windowKey = optionalString(r, 'windowKey')?.trim() || undefined;
    const month = optionalString(r, 'month')?.trim() || undefined;
    const requestOrigin = optionalString(r, 'requestOrigin')?.trim() || undefined;
    // Campaigns-on tenants only (checked against the tenant's campaigns in run; ignored when the switch is off).
    const campaignId = optionalString(r, 'campaignId')?.trim() || undefined;
    if (campaignId && campaignId.length > 64) throw new BadRequestException('campaignId is not valid');
    if (windowKey && !WINDOW_RE.test(windowKey)) throw new BadRequestException('windowKey must look like 2026-11-P1');
    if (month && !MONTH_RE.test(month)) throw new BadRequestException('month must look like 2026-11');
    const futureErr = visibilityReportScopeError({ month, windowKey }, 4, new Date(), true); // future-month check only
    if (futureErr) throw new BadRequestException(futureErr);
    if (windowKey && month && windowKey.slice(0, 7) !== month) {
      throw new BadRequestException('windowKey must be a window of the chosen month');
    }
    return {
      ...(month ? { month } : {}),
      ...(windowKey ? { windowKey } : {}),
      ...(requestOrigin ? { requestOrigin } : {}),
      ...(campaignId ? { campaignId } : {}),
    };
  },
  isHeavy: (p) => !p.windowKey,
  describeParams: (p) => (p.windowKey ? `Window ${p.windowKey}` : p.month ? monthLabel(p.month) : 'This month'),
  fileName: (p, now) => `visibility_report_${p.windowKey ?? p.month ?? istMonthKey(now)}_${utcDateKey(now)}.xlsx`,
  run: runVisibilityCaptures,
};
