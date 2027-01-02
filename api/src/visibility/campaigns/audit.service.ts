/**
 * VisibilityAuditService — the CLIENT-side review of campaign captures (/v1/visibility/audit/*; VISIBILITY-CAMPAIGNS-
 * DESIGN.md "Review", owner decisions 2026-12-31). DORMANT unless the tenant carries the lasting campaign marker
 * (hasCampaignScopeConfig — switch on, campaignHistory or recorded periods; owner 2027-01-02: review continues after a
 * switch-off).
 *
 * Who: a Visibility Auditor (MIS_USER + live grant), head office (CLIENT_ADMIN) and an assumed GIFSY_ADMIN (VIEW-ONLY,
 * owner Q4 2027-01-01) — see VisibilityAuditGate. ALL the tenant's captures are listed / decided here (owner 2027-01-01,
 * additive model): standing (campaignId null, campaign "Standing") and campaign ones.
 *
 * Rules:
 * - Auditor: approve / reject / put on hold a PENDING capture. A HELD capture is read-only for the auditor
 *   ("On hold — waiting for head office").
 * - Head office: approve / reject PENDING and HELD captures (a decision clears the hold).
 * - Assumed Gifsy: queue / detail / media only; the detail says canApprove/canReject/canHold false + readOnlyReason
 *   GIFSY_VIEW_ONLY_MESSAGE; approve / reject / hold → 403 with the same words (gate.forAuditDecision).
 * - On hold is NOT a status: the capture stays SUBMITTED + holdAt/holdByUserId/holdReason (CAPTURE_ON_HOLD event).
 * - Reject reopens the capture for a re-take in the same window (existing rule); after the month ended the response
 *   carries REJECT_AFTER_MONTH_WARNING and retakePossible: false.
 * - Every write goes through the review service's cores + persistReview (lost-update guard → 409) and, for an auditor,
 *   re-reads the grant FOR SHARE inside the write transaction (a revoke waits / wins cleanly).
 */
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { VisibilityMediaService } from '../visibility-media.service';
import {
  CAPTURE_CHANGED_MESSAGE,
  ClientReviewContext,
  ReviewCaptureRow,
  VISIBILITY_REJECT_REASONS,
  VisibilityReviewService,
} from '../visibility-review.service';
import { windowClosedSafe } from '../visibility-metrics';
import {
  ActorRef,
  AUDIT_ALREADY_DECIDED_MESSAGE,
  AUDIT_REVIEW_STATE_LABEL,
  STANDING_CAMPAIGN_FILTER,
  STANDING_CAMPAIGN_LABEL,
  AuditCampaignListResponse,
  AuditCaptureDetail,
  AuditDecisionResponse,
  AuditSelfCheckResponse,
  CAMPAIGN_STATUS_LABEL,
  currentIstMonth,
  deriveCampaignStatus,
  GIFSY_VIEW_ONLY_MESSAGE,
  AuditQueueResponse,
  AuditQueueRow,
  AuditReviewState,
  auditReviewStateOf,
  CAMPAIGN_INVALID_MONTH_MESSAGE,
  CAPTURE_ON_HOLD_EVENT_LABEL,
  HELD_AUDITOR_CANNOT_DECIDE_MESSAGE,
  HELD_READ_ONLY_TEXT,
  HOLD_REASON_MAX,
  HOLD_REASON_REQUIRED_MESSAGE,
  HOLD_REASON_TOO_LONG_MESSAGE,
  isCampaignMonth,
  monthOfWindowKey,
  REJECT_AFTER_MONTH_WARNING,
} from './campaigns.contract';
import { AuditCaller, auditKindMayDecide, VisibilityAuditGate } from './audit-gate';
import { lockAuditorGrant } from './auditor-grant';
import { AuditQueueQueryDto } from './audit.dto';

export const AUDIT_REVIEW_STATES: readonly AuditReviewState[] = [
  'PENDING',
  'ON_HOLD',
  'APPROVED',
  'REJECTED',
  'CHANGES_REQUESTED',
];
export const AUDIT_INVALID_STATUS_MESSAGE = `Status must be one of: ${AUDIT_REVIEW_STATES.join(', ')}.`;
export const AUDIT_CAPTURE_NOT_FOUND_MESSAGE = 'Capture not found.';
/** Approve-ALL that could not approve (a required photo was never captured) — said, never silent. */
export const AUDIT_APPROVE_STILL_PENDING_WARNING =
  'A required photo is missing — the capture is still waiting for review until the rep adds it.';
/** Plain words for a capture that cannot be acted on (decided / waiting for the rep). */
export const AUDIT_DECIDED_READ_ONLY_TEXT: Record<'APPROVED' | 'REJECTED' | 'CHANGES_REQUESTED', string> = {
  APPROVED: 'This capture is approved — nothing left to review.',
  REJECTED: 'This capture was rejected — waiting for the rep to take it again.',
  CHANGES_REQUESTED: 'A re-take was asked for — waiting for the rep.',
};

/** The media path every audit caller (incl. an MIS auditor) can open — tenant-pinned by the media service. */
export function auditMediaUrl(key: string): string {
  return `/v1/visibility/audit/captures/media?key=${encodeURIComponent(key)}`;
}

/** Review-history labels (same words as the platform reviewActionLabel, simplified). */
const ACTION_LABEL: Record<string, string> = {
  SUBMITTED: 'Submitted photos',
  RESUBMITTED: 'Re-took photos',
  PHOTO_APPROVED: 'Approved a photo',
  PHOTO_REJECTED: 'Asked for a re-take of a photo',
  CAPTURE_APPROVED_ALL: 'Approved all photos',
  CAPTURE_REJECTED_ALL: 'Rejected the whole capture',
  CHANGES_REQUESTED_RESULT: `Capture moved to "${AUDIT_REVIEW_STATE_LABEL.CHANGES_REQUESTED}"`,
  CAPTURE_ON_HOLD: CAPTURE_ON_HOLD_EVENT_LABEL,
};

const ROW_SELECT = {
  id: true,
  clientId: true,
  outletId: true,
  outletCode: true,
  outletName: true,
  windowKey: true,
  campaignId: true,
  status: true,
  holdAt: true,
  holdByUserId: true,
  holdReason: true,
  capturedAt: true,
  receivedAt: true,
  geoFenceOk: true,
  submittedBy: { select: { employeeCode: true, user: { select: { name: true } } } },
  outlet: { select: { state: true, zone: true } },
} satisfies Prisma.VisibilityCaptureSelect;

type RowRecord = Prisma.VisibilityCaptureGetPayload<{ select: typeof ROW_SELECT }>;

@Injectable()
export class VisibilityAuditService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly gate: VisibilityAuditGate,
    private readonly review: VisibilityReviewService,
    private readonly media: VisibilityMediaService,
  ) {}

  // ── Queue ───────────────────────────────────────────────────────────────────────────────────────────────────────

  async listCaptures(user: JwtPayload, q: AuditQueueQueryDto): Promise<AuditQueueResponse> {
    const caller = await this.gate.forAudit(user);
    const page = q.page ?? 1;
    const limit = q.limit ?? 50;

    // Owner 2027-01-01 (additive model): the client's auditor reviews ALL the tenant's visibility captures — standing
    // (campaignId null) AND campaign ones. The campaign filter takes a campaign id or STANDING (no campaign).
    const base: Prisma.VisibilityCaptureWhereInput = { clientId: caller.clientId };
    const and: Prisma.VisibilityCaptureWhereInput[] = [];
    if (q.month !== undefined && q.month !== '') {
      if (!isCampaignMonth(q.month)) throw new BadRequestException(CAMPAIGN_INVALID_MONTH_MESSAGE);
      and.push({ windowKey: { startsWith: `${q.month}-` } });
    }
    if (q.campaignId === STANDING_CAMPAIGN_FILTER) and.push({ campaignId: null });
    else if (q.campaignId) and.push({ campaignId: q.campaignId });
    const outletWhere: Prisma.OutletWhereInput = {};
    if (q.state) outletWhere.state = { equals: q.state.trim(), mode: 'insensitive' };
    if (q.zone) outletWhere.zone = { equals: q.zone.trim(), mode: 'insensitive' };
    if (Object.keys(outletWhere).length) and.push({ outlet: outletWhere });
    if (q.q && q.q.trim()) {
      const term = q.q.trim();
      and.push({
        OR: [
          { outletCode: { contains: term, mode: 'insensitive' } },
          { outletName: { contains: term, mode: 'insensitive' } },
        ],
      });
    }
    let statusWhere: Prisma.VisibilityCaptureWhereInput | null = null;
    if (q.status !== undefined && q.status !== '') {
      if (!(AUDIT_REVIEW_STATES as readonly string[]).includes(q.status)) {
        throw new BadRequestException(AUDIT_INVALID_STATUS_MESSAGE);
      }
      statusWhere = stateWhere(q.status as AuditReviewState);
    }
    const filtered: Prisma.VisibilityCaptureWhereInput = { ...base, AND: and };
    const where: Prisma.VisibilityCaptureWhereInput = statusWhere ? { ...base, AND: [...and, statusWhere] } : filtered;

    const [rows, total, heldTotal, ...stateCounts] = await Promise.all([
      this.prisma.visibilityCapture.findMany({
        where,
        select: ROW_SELECT,
        // Oldest first (first-come-first-served, like the Gifsy queue); id breaks ties so paging is stable.
        orderBy: [{ receivedAt: 'asc' }, { id: 'asc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.visibilityCapture.count({ where }),
      // U14: every held capture of the tenant (standing or campaign) — independent of the filters ("On hold — waiting
      // for you").
      this.prisma.visibilityCapture.count({ where: { ...base, ...stateWhere('ON_HOLD') } }),
      ...AUDIT_REVIEW_STATES.map((s) =>
        this.prisma.visibilityCapture.count({ where: { ...base, AND: [...and, stateWhere(s)] } }),
      ),
    ]);
    const counts = Object.fromEntries(AUDIT_REVIEW_STATES.map((s, i) => [s, stateCounts[i] ?? 0])) as Record<
      AuditReviewState,
      number
    >;
    const captures = await this.toRows(caller.clientId, rows);
    return { captures, counts, heldTotal, pagination: { page, limit, total, pages: Math.ceil(total / limit) } };
  }

  // ── Detail ──────────────────────────────────────────────────────────────────────────────────────────────────────

  async getCapture(user: JwtPayload, captureId: string): Promise<{ capture: AuditCaptureDetail }> {
    const caller = await this.gate.forAudit(user);
    const rowRec = await this.loadRow(caller.clientId, captureId);
    const [row] = await this.toRows(caller.clientId, [rowRec]);
    const detail = (await this.review.captureDetailForClient(caller.clientId, captureId)).capture as unknown as {
      currentVersion: number;
      geo?: AuditCaptureDetail['geo'];
      geoFence?: Partial<AuditCaptureDetail['geoFence']>;
      formVersion: number;
      formValues: Record<string, unknown> | null;
      fieldLabels: Record<string, string>;
      photoReviews: Record<string, unknown>;
      duplicateMatches?: Array<{
        hash: string;
        captureId: string;
        outletCode: string;
        windowKey: string;
        campaignId?: string | null;
        stream?: string;
      }>;
      media: Array<{ fieldId: string; key: string; label?: string; type?: string; review?: unknown; fenceStatus?: string }>;
      reviewHistory: Array<{
        id: string;
        action: string;
        reasonCode: string | null;
        reason: string | null;
        actorName: string | null;
        actorRole?: string | null;
        createdAt: Date | string;
      }>;
    };
    // A standing capture has no campaign (no read, `campaign: null`).
    const campaign = rowRec.campaignId
      ? await this.prisma.visibilityCampaign.findFirst({
          where: { id: rowRec.campaignId, clientId: caller.clientId },
          select: { id: true, name: true, instructions: true, sampleImageKeys: true },
        })
      : null;
    const sampleKeys = Array.isArray(campaign?.sampleImageKeys)
      ? (campaign!.sampleImageKeys as unknown[]).filter((k): k is string => typeof k === 'string')
      : [];
    const monthEnded = windowClosedSafe(rowRec.windowKey, new Date(), caller.frequencyPerMonth);
    const perms = withRejectedPhotoBlock(permissionsFor(caller, row.reviewState), detail.photoReviews, detail.fieldLabels);
    return {
      capture: {
        ...row,
        formVersion: detail.formVersion,
        formValues: detail.formValues ?? null,
        fieldLabels: detail.fieldLabels ?? {},
        // Additive extras (label / review / fenceStatus) ride along; `url` = the audit media path (MIS can open it).
        media: (detail.media ?? []).map((m) => ({ ...m, url: auditMediaUrl(m.key) })),
        photoReviews: detail.photoReviews ?? {},
        // Owner sign-off 2027-01-01: the duplicate-photo flag says where the photo was used before — the other capture's
        // outlet code, stream ("Standing" / campaign name) and window (same matches the Gifsy review shows).
        duplicateMatches: (detail.duplicateMatches ?? []).map((d) => ({
          hash: d.hash,
          captureId: d.captureId,
          outletCode: d.outletCode,
          windowKey: d.windowKey,
          campaignId: d.campaignId ?? null,
          stream: d.stream ?? STANDING_CAMPAIGN_LABEL,
        })),
        reviewHistory: (detail.reviewHistory ?? []).map((e) => ({
          id: e.id,
          action: e.action,
          actionLabel: ACTION_LABEL[e.action] ?? String(e.action),
          reasonCode: e.reasonCode ?? null,
          reason: e.reason ?? null,
          actorName: e.actorName ?? null,
          actorRole: e.actorRole ?? null,
          createdAt: new Date(e.createdAt).toISOString(),
        })),
        campaign: rowRec.campaignId
          ? {
              id: rowRec.campaignId,
              name: campaign?.name ?? row.campaignName,
              instructions: campaign?.instructions ?? null,
              sampleImageUrls: sampleKeys.map(auditMediaUrl),
            }
          : null,
        ...perms,
        monthEnded,
        // Stale-review guard: the version the caller saw (decisions send it back as expectedVersion → 409 on a re-take).
        currentVersion: detail.currentVersion,
        // Same geo the Gifsy review shows (this tenant's own capture data).
        geo: detail.geo ?? [],
        geoFence: {
          geoFenceOk: detail.geoFence?.geoFenceOk ?? null,
          distanceMeters: detail.geoFence?.distanceMeters ?? null,
          captureLat: detail.geoFence?.captureLat ?? null,
          captureLng: detail.geoFence?.captureLng ?? null,
          captureAccuracy: detail.geoFence?.captureAccuracy ?? null,
        },
      },
    };
  }

  // ── Self-check + campaign names (nav / queue filter) ────────────────────────────────────────────────────────────

  /**
   * May THIS caller open the visibility audit? Runs the SAME gate as every audit route (role, assumed Gifsy, visibility
   * on, PHOTO_APPROVAL, campaigns on, MIS live grant) and returns its refusal words instead of throwing a 403.
   */
  async selfCheck(user: JwtPayload): Promise<AuditSelfCheckResponse> {
    try {
      await this.gate.forAudit(user);
      return { canAudit: true, role: user.role };
    } catch (e) {
      if (e instanceof ForbiddenException) return { canAudit: false, role: user.role, reason: e.message };
      throw e;
    }
  }

  /** Campaign names for the queue filter — this tenant only, read-only, archived (never started) left out. */
  async listCampaigns(user: JwtPayload): Promise<AuditCampaignListResponse> {
    const caller = await this.gate.forAudit(user);
    const rows = await this.prisma.visibilityCampaign.findMany({
      where: { clientId: caller.clientId, archivedAt: null },
      select: { id: true, name: true, startMonth: true, endMonth: true, archivedAt: true },
      orderBy: [{ startMonth: 'desc' }, { name: 'asc' }],
    });
    const now = currentIstMonth();
    return {
      campaigns: rows.map((c) => {
        const status = deriveCampaignStatus(c, now);
        return { id: c.id, name: c.name, startMonth: c.startMonth, endMonth: c.endMonth, status, statusLabel: CAMPAIGN_STATUS_LABEL[status] };
      }),
    };
  }

  // ── Media (tenant-pinned; the MIS auditor cannot use the admin media route) ─────────────────────────────────────

  async viewMedia(user: JwtPayload, key: string) {
    await this.gate.forAudit(user);
    return this.media.viewMedia(user, key);
  }

  // ── Decisions ───────────────────────────────────────────────────────────────────────────────────────────────────

  async approve(user: JwtPayload, captureId: string, expectedVersion?: number): Promise<AuditDecisionResponse> {
    const caller = await this.gate.forAuditDecision(user);
    const capture = await this.loadDecidable(caller, captureId, expectedVersion);
    const res = await this.review.approveAsClient(user, capture, this.ctx(user, caller));
    const warnings = res.capture.status === 'APPROVED' ? [] : [AUDIT_APPROVE_STILL_PENDING_WARNING];
    return { capture: await this.rowOf(caller.clientId, captureId), warnings };
  }

  async reject(
    user: JwtPayload,
    captureId: string,
    reasonCode: string,
    reason?: string | null,
    expectedVersion?: number,
  ): Promise<AuditDecisionResponse & { retakePossible: boolean }> {
    const caller = await this.gate.forAuditDecision(user);
    if (!(VISIBILITY_REJECT_REASONS as readonly string[]).includes(reasonCode)) {
      throw new BadRequestException(`reasonCode must be one of: ${VISIBILITY_REJECT_REASONS.join(', ')}`);
    }
    const capture = await this.loadDecidable(caller, captureId, expectedVersion);
    const detail = typeof reason === 'string' && reason.trim() ? reason.trim() : undefined;
    await this.review.rejectAsClient(user, capture, reasonCode, detail, this.ctx(user, caller));
    const retakePossible = !windowClosedSafe(capture.windowKey, new Date(), caller.frequencyPerMonth);
    return {
      capture: await this.rowOf(caller.clientId, captureId),
      warnings: retakePossible ? [] : [REJECT_AFTER_MONTH_WARNING],
      retakePossible,
    };
  }

  async hold(user: JwtPayload, captureId: string, reason: unknown, expectedVersion?: number): Promise<AuditDecisionResponse> {
    const caller = await this.gate.forAuditDecision(user);
    const text = typeof reason === 'string' ? reason.trim() : '';
    if (!text) throw new BadRequestException(HOLD_REASON_REQUIRED_MESSAGE);
    if (text.length > HOLD_REASON_MAX) throw new BadRequestException(HOLD_REASON_TOO_LONG_MESSAGE);
    const capture = await this.loadCampaignCapture(caller.clientId, captureId);
    this.assertExpectedVersion(capture, expectedVersion);
    await this.review.holdAsClient(user, capture, text, this.ctx(user, caller));
    return { capture: await this.rowOf(caller.clientId, captureId), warnings: [] };
  }

  // ── Internals ───────────────────────────────────────────────────────────────────────────────────────────────────

  private ctx(user: JwtPayload, caller: AuditCaller): ClientReviewContext {
    return caller.kind === 'AUDITOR'
      ? { actorRole: user.role, lockInTx: (tx) => lockAuditorGrant(tx, caller.clientId, user.sub) }
      : { actorRole: user.role };
  }

  private assertExpectedVersion(capture: { currentVersion: number }, expectedVersion?: number): void {
    if (expectedVersion !== undefined && expectedVersion !== capture.currentVersion) {
      throw new ConflictException(CAPTURE_CHANGED_MESSAGE);
    }
  }

  /** Full capture row of THIS tenant (standing or campaign — owner 2027-01-01); 404 on miss. */
  private async loadCampaignCapture(clientId: string, captureId: string): Promise<ReviewCaptureRow> {
    const capture = await this.prisma.visibilityCapture.findFirst({ where: { id: captureId, clientId } });
    if (!capture) throw new NotFoundException(AUDIT_CAPTURE_NOT_FOUND_MESSAGE);
    return capture;
  }

  /** A capture this caller may approve / reject now (pending; held only for head office). */
  private async loadDecidable(caller: AuditCaller, captureId: string, expectedVersion?: number): Promise<ReviewCaptureRow> {
    const capture = await this.loadCampaignCapture(caller.clientId, captureId);
    this.assertExpectedVersion(capture, expectedVersion);
    if (capture.status !== 'SUBMITTED') throw new BadRequestException(AUDIT_ALREADY_DECIDED_MESSAGE);
    if (capture.holdAt && caller.kind === 'AUDITOR') throw new ForbiddenException(HELD_AUDITOR_CANNOT_DECIDE_MESSAGE);
    return capture;
  }

  private async loadRow(clientId: string, captureId: string): Promise<RowRecord> {
    const row = await this.prisma.visibilityCapture.findFirst({ where: { id: captureId, clientId }, select: ROW_SELECT });
    if (!row) throw new NotFoundException(AUDIT_CAPTURE_NOT_FOUND_MESSAGE);
    return row;
  }

  private async rowOf(clientId: string, captureId: string): Promise<AuditQueueRow> {
    const [row] = await this.toRows(clientId, [await this.loadRow(clientId, captureId)]);
    return row;
  }

  /** Map rows → AuditQueueRow (campaign names + hold actors in one read each). */
  private async toRows(clientId: string, rows: RowRecord[]): Promise<AuditQueueRow[]> {
    const campaignIds = [...new Set(rows.map((r) => r.campaignId).filter((x): x is string => !!x))];
    const holderIds = [...new Set(rows.map((r) => r.holdByUserId).filter((x): x is string => !!x))];
    const [campaigns, holders] = await Promise.all([
      campaignIds.length
        ? this.prisma.visibilityCampaign.findMany({ where: { id: { in: campaignIds }, clientId }, select: { id: true, name: true } })
        : Promise.resolve([] as Array<{ id: string; name: string }>),
      holderIds.length
        ? this.prisma.user.findMany({ where: { id: { in: holderIds } }, select: { id: true, name: true, role: true } })
        : Promise.resolve([] as Array<{ id: string; name: string; role: string }>),
    ]);
    const campaignName = new Map(campaigns.map((c) => [c.id, c.name]));
    const holder = new Map(holders.map((u) => [u.id, u]));
    const clean = (v: string | null | undefined) => (typeof v === 'string' && v.trim() ? v.trim() : null);
    return rows.map((r) => {
      const reviewState = auditReviewStateOf({ status: r.status, holdAt: r.holdAt });
      const by = r.holdByUserId ? holder.get(r.holdByUserId) : undefined;
      const heldBy: ActorRef = { id: r.holdByUserId ?? '', name: by?.name ?? null, role: by?.role ?? null };
      return {
        id: r.id,
        outletId: r.outletId,
        outletCode: r.outletCode,
        outletName: r.outletName,
        state: clean(r.outlet?.state),
        zone: clean(r.outlet?.zone),
        windowKey: r.windowKey,
        month: monthOfWindowKey(r.windowKey),
        campaignId: r.campaignId ?? null,
        // Standing capture → "Standing"; a campaign row that no longer exists is said so — never a blank name.
        campaignName: r.campaignId ? (campaignName.get(r.campaignId) ?? 'Unknown campaign') : STANDING_CAMPAIGN_LABEL,
        status: r.status,
        reviewState,
        reviewLabel: AUDIT_REVIEW_STATE_LABEL[reviewState],
        hold: r.holdAt ? { heldAt: r.holdAt.toISOString(), heldBy, reason: r.holdReason ?? '' } : null,
        capturedAt: r.capturedAt ? r.capturedAt.toISOString() : null,
        receivedAt: r.receivedAt.toISOString(),
        geoFenceOk: r.geoFenceOk ?? null,
        submittedBy: r.submittedBy
          ? { name: r.submittedBy.user?.name ?? null, employeeCode: r.submittedBy.employeeCode ?? null }
          : null,
      };
    });
  }
}

/** Where-clause of one audit review state (On hold = SUBMITTED + holdAt). */
export function stateWhere(s: AuditReviewState): Prisma.VisibilityCaptureWhereInput {
  switch (s) {
    case 'PENDING':
      return { status: 'SUBMITTED', holdAt: null };
    case 'ON_HOLD':
      return { status: 'SUBMITTED', holdAt: { not: null } };
    default:
      return { status: s };
  }
}

/**
 * S7: a photo of this capture was already REJECTED (by a Gifsy per-photo review — e.g. an optional photo, which leaves
 * the capture waiting) → "Approve" would be refused by the approve core (PHOTO_REJECTED_APPROVE_MESSAGE), so it is not
 * offered: canApprove false + `approveBlockedReason` naming the photo(s). Reject / hold stay as they were.
 */
export function withRejectedPhotoBlock<P extends { canApprove: boolean }>(
  perms: P,
  photoReviews: Record<string, unknown> | null | undefined,
  fieldLabels: Record<string, string> | null | undefined,
): P & { approveBlockedReason: string | null } {
  const rejected = Object.entries(photoReviews ?? {})
    .filter(([, r]) => (r as { status?: unknown } | null)?.status === 'REJECTED')
    .map(([id]) => fieldLabels?.[id] || id);
  if (!perms.canApprove || rejected.length === 0) return { ...perms, approveBlockedReason: null };
  return {
    ...perms,
    canApprove: false,
    // N10 (2027-01-02): neutral words — never implies Gifsy decides now (a Gifsy per-photo reject can predate the switch).
    approveBlockedReason:
      rejected.length === 1
        ? `This photo "${rejected[0]}" was rejected earlier — the rep must take it again first. You can still reject or put it on hold.`
        : `These photos "${rejected.join('", "')}" were rejected earlier — the rep must take them again first. You can still reject or put it on hold.`,
  };
}

/** What THIS caller may do on a capture in `state` (+ the plain words when nothing). */
export function permissionsFor(
  caller: Pick<AuditCaller, 'kind'>,
  state: AuditReviewState,
): { canApprove: boolean; canReject: boolean; canHold: boolean; readOnlyReason: string | null } {
  // Q4 (owner 2027-01-01): an assumed Gifsy is view-only on the client audit — whatever the capture's state.
  if (!auditKindMayDecide(caller.kind)) {
    return { canApprove: false, canReject: false, canHold: false, readOnlyReason: GIFSY_VIEW_ONLY_MESSAGE };
  }
  if (state === 'PENDING') return { canApprove: true, canReject: true, canHold: true, readOnlyReason: null };
  if (state === 'ON_HOLD') {
    return caller.kind === 'AUDITOR'
      ? { canApprove: false, canReject: false, canHold: false, readOnlyReason: HELD_READ_ONLY_TEXT }
      : { canApprove: true, canReject: true, canHold: false, readOnlyReason: null };
  }
  return { canApprove: false, canReject: false, canHold: false, readOnlyReason: AUDIT_DECIDED_READ_ONLY_TEXT[state] };
}
