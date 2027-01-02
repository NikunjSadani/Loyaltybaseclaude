import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { NotificationsService } from '../notifications/notifications.service';
import {
  GIFSY_VIEW_ONLY_MESSAGE,
  hasCampaignScopeConfig,
  HOLD_ALREADY_MESSAGE,
  HOLD_ONLY_PENDING_MESSAGE,
  STANDING_CAMPAIGN_LABEL,
} from './campaigns/campaigns.contract';
import { getCampaignFormVersion, isCampaignCaptureRef, resolveCampaignFormVersion } from './campaigns/campaign-form.helper';
import { Prisma, VisibilityCaptureStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { TenantService } from '../tenant/tenant.service';
import { TenantSettingsService } from '../tenant/tenant-settings.service';
import { JwtPayload } from '../common/decorators/current-user.decorator';
import { VisibilityFormSchema } from './visibility-types';
import {
  MEDIA_FIELD_TYPES,
  readMediaValue,
  parseGpsPoint,
  GpsCapture,
  outletContextValues,
  readPhotoReviews,
  gatingCameraFieldIds,
  presentCameraFieldIds,
  deriveCaptureStatus,
  PhotoReview,
  PhotoReviews,
} from './visibility-form.helper';
import {
  classifyPhotoFence,
  fenceDistanceMeters,
  outletMasterFencePolicy,
  PhotoFencePolicy,
  PhotoFenceStatus,
} from './geo-fence.helper';
import { isRealFix } from '../common/location-gate.helper';
import {
  AdminListCapturesQueryDto,
  VISIBILITY_REJECT_REASON_CODES,
} from './dto/visibility-capture.dto';
import { isGifsyOperator } from '../common/tenant-scope';
import {
  APPROVE_OVERRIDE_REASON_CODE,
  appendReviewEvents,
  compareEventsNewestFirst,
  IMPORTED_REVIEW_ACTOR_LABEL,
  ReviewEventInput,
} from './visibility-review-events';
import { isImportedVisibilityCapture } from './visibility-portal-go-live';
import {
  buildPhotoAttemptHistory,
  cameraFieldsOf,
  HistoryEventRow,
  PhotoAttemptHistory,
} from './visibility-photo-history';
import { windowClosedSafe } from './visibility-metrics';
import { isOverrideGraceOver, overrideGraceDates } from './visibility-window.helper';
import { OVERRIDE_GRACE_DAYS_MAX } from '../tenant/tenant-settings.service';
import { guidePhotoFields } from './visibility-guide.read';
import { VisibilityGuideService } from './visibility-guide.service';
import { isGuideMonth } from './visibility-guide.resolve';
import type { GuideResolution } from './visibility-guide.types';

/** 409 text when a review lost a race with another change to the same capture (L2). */
export const CAPTURE_CHANGED_MESSAGE = 'This visit was just changed by someone else — reload';

/** approve-ALL's refusal while a present photo is REJECTED — unchanged text (every tenant without the override). */
export const PHOTO_REJECTED_APPROVE_MESSAGE =
  'A photo is rejected and must be re-captured before the capture can be approved.';

/** Re-exported (single source: visibility-review-events.ts, also read by the Excel export). */
export { APPROVE_OVERRIDE_REASON_CODE };

/** 400 text when an override is attempted after the capture's window has closed (owner 2026-12-23). */
export const OVERRIDE_WINDOW_CLOSED_MESSAGE =
  'This window has closed — a rejected photo can no longer be approved by override.';

/** 409 text when an override request does not match the capture as it is now (audit #2 — stale / unseen change). */
export const OVERRIDE_STALE_MESSAGE = 'This capture changed — reload and review again';

/** 400 text when an override would NOT make the capture APPROVED (a required photo was never captured — audit #3). */
export const OVERRIDE_MISSING_PHOTO_MESSAGE =
  'A required photo is missing — the rep must add it before this can be approved.';

/** 400 text: per-photo approve of a REJECTED photo while the tenant's override switch is OFF (owner 2026-12-23). */
export const PHOTO_REJECTED_NO_OVERRIDE_MESSAGE =
  'This photo was rejected — the rep must re-take it before it can be approved.';

/** The tenant's override grace in whole days (0 unless an integer 1–10 is configured). */
function overrideGraceDaysOf(cfg: { overrideGraceDays?: unknown } | null | undefined): number {
  const g = cfg?.overrideGraceDays;
  return Number.isInteger(g) && (g as number) >= 1 && (g as number) <= OVERRIDE_GRACE_DAYS_MAX ? (g as number) : 0;
}

/** isOverrideGraceOver that never throws (a key the current frequency does not have → over, like windowClosedSafe). */
function overrideGraceOverSafe(windowKey: string, now: Date, freq: number, graceDays: number): boolean {
  try {
    return isOverrideGraceOver(windowKey, now, freq, graceDays);
  } catch {
    return true;
  }
}

/** What the reviewer saw — REQUIRED for any override (approve-all or per-photo); any mismatch → 409. */
export interface OverrideViewOptions {
  expectedVersion?: number;
  expectedUpdatedAt?: string;
  expectedRejectedFieldIds?: string[];
}

/** Options of an approve-ALL request (POST /captures/:id/approve body). */
export interface ApproveCaptureOptions extends OverrideViewOptions {
  /** Approve even though photo(s) are REJECTED — honoured ONLY when the tenant switch is ON. */
  overrideRejected?: boolean;
  /** The capture version the reviewer was looking at — REQUIRED with overrideRejected (stale-page guard). */
  expectedVersion?: number;
  /** The capture's updatedAt as shown (ISO) — REQUIRED with overrideRejected (any review since → 409). */
  expectedUpdatedAt?: string;
  /** The photo field ids the reviewer saw as REJECTED — REQUIRED with overrideRejected (exact set match). */
  expectedRejectedFieldIds?: string[];
}

/** Visibility campaigns: the hold columns a decision / re-take clears (only written when the capture WAS held). */
const HOLD_CLEARED = { holdAt: null, holdByUserId: null, holdReason: null } as const;

/** Visibility campaigns notification titles (campaign tenants only). */
export const RETAKE_NEEDED_SUBJECT = 'Re-take needed';
export const HOLD_NOTIFY_SUBJECT = 'Visibility capture on hold — waiting for head office';

/** The capture row as loaded by loadCapture (every scalar column). */
export type ReviewCaptureRow = Prisma.VisibilityCaptureGetPayload<Record<string, never>>;

/**
 * Visibility campaigns — a decision made on the CLIENT audit path (/v1/visibility/audit). Absent on every Gifsy path.
 * `actorRole` is written on the review event; `lockInTx` runs inside the write transaction (auditor grant FOR SHARE).
 */
export interface ClientReviewContext {
  actorRole: string;
  lockInTx?: (tx: Prisma.TransactionClient) => Promise<void>;
}

/**
 * The controlled reject-reason vocabulary for the Visibility review queue (D12).
 * Re-exported from the DTO's single source of truth so callers can import it from the
 * service (the DTO validator and this service validate against the same list).
 */
export const VISIBILITY_REJECT_REASONS = VISIBILITY_REJECT_REASON_CODES;

/**
 * The outlet's programme (`Outlet.programName`, e.g. Bajaj "Unnati"/"SAMT"), sub-programme
 * (`Outlet.programCategory`, e.g. "Elite"/"Privilege"), and its State / Zone from the outlet master
 * (owner 2026-11-23: the reviewer needs to see which state / zone a capture belongs to) — reviewer
 * context for the queue + detail; additive fields; null when the outlet has none (blank values are null).
 */
function outletProgram(
  outlet:
    | { programName: string | null; programCategory: string | null; state?: string | null; zone?: string | null }
    | null
    | undefined,
): { programName: string | null; programCategory: string | null; outletState: string | null; outletZone: string | null } {
  const clean = (v: string | null | undefined) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  return {
    programName: outlet?.programName ?? null,
    programCategory: outlet?.programCategory ?? null,
    outletState: clean(outlet?.state),
    outletZone: clean(outlet?.zone),
  };
}

/**
 * Visibility campaigns leak guard: drop the campaign-only columns from a whole-row capture read (capture campaignId +
 * hold columns, each submission's campaignId) so a tenant WITHOUT the switch gets exactly the pre-campaign payload.
 * Keys that are absent stay absent (no `undefined` keys are introduced). The static type is kept (runtime keys removed).
 */
export function stripCampaignColumns<T extends object>(row: T): T {
  const {
    campaignId: _campaignId,
    holdAt: _holdAt,
    holdByUserId: _holdByUserId,
    holdReason: _holdReason,
    ...rest
  } = row as T & { campaignId?: unknown; holdAt?: unknown; holdByUserId?: unknown; holdReason?: unknown };
  const subs = (rest as { submissions?: unknown }).submissions;
  if (Array.isArray(subs)) {
    (rest as { submissions?: unknown }).submissions = subs.map((s) => {
      if (!s || typeof s !== 'object') return s;
      const { campaignId: _subCampaignId, ...sRest } = s as { campaignId?: unknown };
      return sRest;
    });
  }
  return rest as unknown as T;
}

/**
 * Display labels for every stored formValues key of a capture (the reviewer's "Captured values" list).
 * Resolution order per key: the form VERSION the values were validated against (`snapshot` = the
 * capture's formVersion row) → the tenant's CURRENT form (`current`; only consulted for keys the
 * snapshot lacks, e.g. a snapshot row missing on an old capture) → absent (the UI shows the raw id).
 * Pure; display only. A blank label is treated as missing.
 */
export function capturedFieldLabels(
  formValues: Prisma.JsonValue | null,
  snapshot: VisibilityFormSchema | null,
  current: VisibilityFormSchema | null,
): Record<string, string> {
  if (!formValues || typeof formValues !== 'object' || Array.isArray(formValues)) return {};
  const labelOf = (schema: VisibilityFormSchema | null, id: string): string | null => {
    const l = (schema?.fields ?? []).find((f) => f.id === id)?.label;
    return typeof l === 'string' && l.trim() ? l.trim() : null;
  };
  const out: Record<string, string> = {};
  for (const id of Object.keys(formValues)) {
    const label = labelOf(snapshot, id) ?? labelOf(current, id);
    if (label) out[id] = label;
  }
  return out;
}

/**
 * VisibilityReviewService — GIFSY_ADMIN review of Visibility (POSM) captures (Stream B,
 * design D12). Approve / reject-with-reason (reject re-opens the window), plus the
 * captured-data queue: list (filters) + single-capture detail (values + auth-gated media
 * view paths + geo + submission history + cross-outlet duplicate-photo matches).
 *
 * A GIFSY_ADMIN is the cross-tenant operator; the assumed-tenant clientId lives in the
 * JWT (operator-context token). Every read/write is gated on the target capture's own
 * clientId (`visibilityEnabled`) and scoped by it.
 */
@Injectable()
export class VisibilityReviewService {
  private readonly guideLogger = new Logger('VisibilityGuideRead');
  private readonly notifyLogger = new Logger('VisibilityAuditNotify');

  constructor(
    private readonly prisma: PrismaService,
    private readonly tenant: TenantService,
    private readonly tenantSettings: TenantSettingsService,
    private readonly guide: VisibilityGuideService,
    // Visibility campaigns notifications only (@Global module; optional so the review works without it).
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  private assertGifsy(user: JwtPayload): void {
    // RBAC Option-X: GIFSY_STAFF (permission-gated) is a platform operator
    if (!isGifsyOperator(user)) {
      throw new ForbiddenException('Forbidden - Gifsy Admin only');
    }
  }

  private async assertEnabled(clientId: string): Promise<void> {
    if (!(await this.tenant.resolveVisibilityEnabled(clientId))) {
      throw new ForbiddenException('Visibility is not enabled for this tenant.');
    }
  }

  /**
   * Q4 (owner 2027-01-01): on a tenant with campaign scope information (hasCampaignScopeConfig — the campaigns switch on
   * OR recorded campaign periods; tenant-level, not per capture) the CLIENT reviews its own photos (Visibility Auditor +
   * head office) and Gifsy is VIEW-ONLY → every Gifsy review decision (approve / reject / per-photo review) is refused
   * 403 GIFSY_VIEW_ONLY_MESSAGE, nothing written. A tenant without any campaign config (Bajaj) → no-op (one settings
   * read; the decision then runs exactly as before). Read FRESH (cache busted, same as getConfigFresh in the capture
   * service): a just-turned-on switch must stop Gifsy decisions at once on every API instance, never after the TTL.
   */
  private async assertGifsyMayDecide(clientId: string): Promise<void> {
    this.tenantSettings.invalidate(clientId);
    if (hasCampaignScopeConfig((await this.tenantSettings.getEffectiveSettings(clientId))?.visibilityConfig)) {
      throw new ForbiddenException(GIFSY_VIEW_ONLY_MESSAGE);
    }
  }

  /**
   * The tenant's approve-override switch (`visibilityConfig.allowApproveOverride`, strict `=== true`). Read FRESH (cache
   * busted) — it gates a money path, so turning it OFF must take effect at once on every API instance.
   */
  private async approveOverrideConfig(
    clientId: string,
  ): Promise<{ allowed: boolean; frequencyPerMonth: number; graceDays: number }> {
    this.tenantSettings.invalidate(clientId);
    const cfg = (await this.tenantSettings.getEffectiveSettings(clientId)).visibilityConfig;
    return {
      allowed: cfg?.allowApproveOverride === true,
      frequencyPerMonth: cfg?.frequencyPerMonth ?? 1,
      graceDays: overrideGraceDaysOf(cfg),
    };
  }

  /**
   * Owner 2026-12-23: an override is allowed ONLY while the capture's window is open. "Closed" = the SAME rule the
   * queue / report / Excel use for "Not approved — window closed" (`windowClosedSafe`, IST, the tenant's frequency; a
   * key the current frequency does not have counts as closed). Owner 2027-01-01: PLUS the tenant's override grace
   * (`visibilityConfig.overrideGraceDays`, 0–10 IST days after the window's last day; 0 / absent = exactly the old rule).
   */
  private assertOverrideWindowOpen(windowKey: string, frequencyPerMonth: number, graceDays: number): void {
    if (overrideGraceOverSafe(windowKey, new Date(), frequencyPerMonth, graceDays)) {
      throw new BadRequestException(OVERRIDE_WINDOW_CLOSED_MESSAGE);
    }
  }

  /**
   * Stale-view guard for every override (audit #2): it applies ONLY to exactly what the reviewer was looking at — the
   * same version, the same row (`updatedAt`: any review since — e.g. another reviewer rejecting photo B, or the whole
   * capture as a duplicate — moves it without a new version) AND the same set of rejected photos. Any mismatch or a
   * missing value → 409, nothing written. The rejected photos are compared as the review screen lists them: every
   * CAMERA field holding a photo whose review is REJECTED (the screen does not evaluate visibility rules, so neither
   * does this comparison).
   */
  private assertOverrideViewCurrent(
    capture: { currentVersion: number; updatedAt?: Date | string | null },
    schema: VisibilityFormSchema | null,
    merged: Record<string, unknown>,
    reviews: PhotoReviews,
    view: OverrideViewOptions,
  ): void {
    if (view.expectedVersion !== capture.currentVersion) {
      throw new ConflictException(OVERRIDE_STALE_MESSAGE);
    }
    const seenAt = view.expectedUpdatedAt ? Date.parse(view.expectedUpdatedAt) : NaN;
    const rowAt = capture.updatedAt ? new Date(capture.updatedAt).getTime() : NaN;
    if (!Number.isFinite(seenAt) || !Number.isFinite(rowAt) || seenAt !== rowAt) {
      throw new ConflictException(OVERRIDE_STALE_MESSAGE);
    }
    const rejectedShown = (schema?.fields ?? [])
      .filter((f) => f.type === 'CAMERA' && readMediaValue(merged[f.id]).key && reviews[f.id]?.status === 'REJECTED')
      .map((f) => f.id);
    const sent = Array.isArray(view.expectedRejectedFieldIds) ? view.expectedRejectedFieldIds : null;
    const norm = (a: string[]) => [...new Set(a)].sort();
    const a = sent ? norm(sent) : null;
    const b = norm(rejectedShown);
    if (!a || a.length !== b.length || a.some((x, i) => x !== b[i])) {
      throw new ConflictException(OVERRIDE_STALE_MESSAGE);
    }
  }

  /**
   * S5 switch-off parity for the Gifsy DECISION responses (approve / reject / per-photo review): the written row comes
   * back with every column, so on a tenant WITHOUT the switch the campaign columns (campaignId + hold*) are stripped —
   * the payload is exactly the pre-campaign one. Settings are read only when such a key is present; switch on → as is.
   */
  private async decisionParity<R extends { capture: object }>(clientId: string, res: R): Promise<R> {
    const keys = ['campaignId', 'holdAt', 'holdByUserId', 'holdReason'];
    if (!res?.capture || !keys.some((k) => Object.prototype.hasOwnProperty.call(res.capture, k))) return res;
    if (hasCampaignScopeConfig((await this.tenantSettings.getEffectiveSettings(clientId))?.visibilityConfig)) return res;
    return { ...res, capture: stripCampaignColumns(res.capture) };
  }

  /** Load a capture (tenant enforced from the row); 404 on miss. */
  private async loadCapture(user: JwtPayload, captureId: string) {
    const capture = await this.prisma.visibilityCapture.findFirst({
      where: { id: captureId, clientId: user.clientId },
    });
    if (!capture) throw new NotFoundException('Capture not found.');
    return capture;
  }

  // ── Per-photo + whole-capture review (D12 + VISIBILITY-PER-PHOTO-APPROVAL) ──────

  /**
   * The capture's form-version schema + the merged values (stored formValues + the
   * SERVER outlet context used for `requiredWhen`) + the raw formValues. The outlet context
   * is server-authoritative (never from the client), so the required-photo gating cannot be
   * spoofed. Both schema/outlet are null-safe.
   */
  private async resolveReviewContext(capture: {
    clientId: string;
    outletId: string;
    formVersion: number;
    formValues: Prisma.JsonValue | null;
    campaignId?: string | null;
  }): Promise<{
    schema: VisibilityFormSchema | null;
    merged: Record<string, unknown>;
    formValues: Record<string, unknown>;
  }> {
    // Campaign capture → its campaign form whenever the tenant carries the LASTING campaign marker (hasCampaignScopeConfig —
    // the same rule as the detail view; owner 2027-01-02: a switch-off never changes which form a campaign capture is
    // judged against). Settings are read ONLY for a capture that carries a campaignId — never for a tenant without
    // campaigns, whose reads stay exactly as before.
    const campaignId =
      isCampaignCaptureRef(capture) &&
      hasCampaignScopeConfig((await this.tenantSettings.getEffectiveSettings(capture.clientId))?.visibilityConfig)
        ? capture.campaignId
        : null;
    const schema = await this.resolveFormSnapshot(capture.clientId, capture.formVersion, campaignId);
    const outlet = await this.prisma.outlet.findFirst({
      where: { id: capture.outletId, clientId: capture.clientId },
      // Both outlet-context clause sources (`__subProgram__`, `__program__`).
      select: { programCategory: true, programName: true },
    });
    const formValues =
      capture.formValues && typeof capture.formValues === 'object' && !Array.isArray(capture.formValues)
        ? (capture.formValues as Record<string, unknown>)
        : {};
    const merged = { ...formValues, ...outletContextValues(outlet ?? {}) };
    return { schema, merged, formValues };
  }

  /**
   * Persist a review decision: update the live capture row AND mirror the review map onto
   * the CURRENT version's immutable submission snapshot (an additive annotation — the
   * evidence `formValues`/media keys are never touched), so each version retains its review
   * trace. One transaction.
   */
  private async persistReview(
    capture: { id: string; currentVersion: number; status: VisibilityCaptureStatus | string; updatedAt?: Date | null },
    data: Prisma.VisibilityCaptureUncheckedUpdateInput,
    events: ReviewEventInput[],
    /**
     * Visibility campaigns (client audit paths only; every existing caller passes nothing → unchanged):
     * `lockInTx` runs first inside the transaction (the auditor grant `FOR SHARE`, so a revoke waits for this decision);
     * `mirrorSubmission: false` skips the submission photoReviews mirror (a hold changes no photo decision).
     */
    persistOpts: { lockInTx?: (tx: Prisma.TransactionClient) => Promise<void>; mirrorSubmission?: boolean } = {},
  ) {
    return this.prisma.$transaction(async (tx) => {
      if (persistOpts.lockInTx) await persistOpts.lockInTx(tx);
      // Lost-update guard: the decision was computed from the row as READ above, so write only if
      // the row is still exactly that one (same status, version and updatedAt). Postgres re-checks
      // this WHERE under the row lock, so of two concurrent reviews / a review racing a resubmit only
      // the first wins; the other gets a clear 409 and writes NO event — history and the live row
      // can never diverge.
      let updated;
      try {
        updated = await tx.visibilityCapture.update({
          where: {
            id: capture.id,
            status: capture.status as VisibilityCaptureStatus,
            currentVersion: capture.currentVersion,
            ...(capture.updatedAt ? { updatedAt: capture.updatedAt } : {}),
          },
          data,
        });
      } catch (e) {
        if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2025') {
          throw new ConflictException(CAPTURE_CHANGED_MESSAGE);
        }
        throw e;
      }
      if (persistOpts.mirrorSubmission !== false) {
        await tx.visibilityCaptureSubmission.updateMany({
          where: { captureId: capture.id, version: capture.currentVersion },
          data: { photoReviews: data.photoReviews ?? Prisma.JsonNull },
        });
      }
      // Permanent review history — same transaction, so a decision is never stored without its event.
      await appendReviewEvents(tx, events);
      return updated;
    });
  }

  /** The common identity of a review event for this capture + reviewer. */
  private eventBase(
    capture: { id: string; clientId: string; outletId: string; windowKey: string; currentVersion: number },
    user: JwtPayload,
    at: Date,
    /** Client audit paths only — the Gifsy paths never pass it (the event row is then exactly as before). */
    actorRole?: string,
  ) {
    return {
      clientId: capture.clientId,
      captureId: capture.id,
      outletId: capture.outletId,
      windowKey: capture.windowKey,
      version: capture.currentVersion,
      actorUserId: user.sub,
      actorName: user.name ?? null,
      createdAt: at,
      ...(actorRole ? { actorRole } : {}),
    };
  }

  /**
   * Review ONE photo (CAMERA field) individually: set its review and recompute + persist the
   * server-authoritative DERIVED capture status (all required photos APPROVED → APPROVED;
   * any REJECTED → CHANGES_REQUESTED; else SUBMITTED). GIFSY-gated. `fieldId` must be a
   * CAMERA field of the capture's form version that currently holds a submitted photo; a
   * REJECTED decision needs a controlled reasonCode.
   */
  async reviewPhoto(
    user: JwtPayload,
    captureId: string,
    fieldId: string,
    decision: PhotoReview['status'],
    reasonCode?: string,
    reason?: string,
    /** Approve-over-rejection only (switch ON): the view the reviewer saw — see ApproveCaptureOptions. */
    view: OverrideViewOptions = {},
  ) {
    this.assertGifsy(user);
    if (decision !== 'APPROVED' && decision !== 'REJECTED') {
      throw new BadRequestException('decision must be APPROVED or REJECTED.');
    }
    const capture = await this.loadCapture(user, captureId);
    await this.assertEnabled(capture.clientId);
    await this.assertGifsyMayDecide(capture.clientId);
    if (capture.status === 'APPROVED') {
      throw new BadRequestException('This capture is already approved.');
    }
    if (decision === 'REJECTED' && !(VISIBILITY_REJECT_REASONS as readonly string[]).includes(reasonCode ?? '')) {
      throw new BadRequestException(
        `reasonCode must be one of: ${VISIBILITY_REJECT_REASONS.join(', ')}`,
      );
    }

    const { schema, merged, formValues } = await this.resolveReviewContext(capture);
    const field = (schema?.fields ?? []).find((f) => f.id === fieldId && f.type === 'CAMERA');
    if (!field) {
      throw new BadRequestException(`"${fieldId}" is not a CAMERA field of this capture's form.`);
    }
    if (!readMediaValue(formValues[fieldId]).key) {
      throw new BadRequestException(`Field "${field.label}" has no submitted photo to review.`);
    }
    // Approving a photo that is ALREADY approved changes nothing → no write, no second history event.
    if (decision === 'APPROVED' && readPhotoReviews(capture.photoReviews)[fieldId]?.status === 'APPROVED') {
      return this.decisionParity(capture.clientId, { capture });
    }

    // Approving a photo that is currently REJECTED (owner decision 2026-12-23, ⚠️ PLATFORM-WIDE, approved): with the
    // tenant's approve-override switch OFF it is REFUSED on every tenant (the rep must re-take it). With the switch ON it
    // is an override: only for exactly the view the reviewer saw (stale-view guard → 409), only while the window is
    // open, and marked in the event. Approving a pending photo and rejecting a photo never reach this branch.
    let overridesRejection = false;
    if (decision === 'APPROVED' && readPhotoReviews(capture.photoReviews)[fieldId]?.status === 'REJECTED') {
      const ov = await this.approveOverrideConfig(capture.clientId);
      if (!ov.allowed) {
        throw new BadRequestException(PHOTO_REJECTED_NO_OVERRIDE_MESSAGE);
      }
      this.assertOverrideViewCurrent(capture, schema, merged, readPhotoReviews(capture.photoReviews), view);
      this.assertOverrideWindowOpen(capture.windowKey, ov.frequencyPerMonth, ov.graceDays);
      overridesRejection = true;
    }

    const now = new Date();
    const review: PhotoReview =
      decision === 'APPROVED'
        ? { status: 'APPROVED', reviewedAt: now.toISOString(), reviewedByUserId: user.sub }
        : {
            status: 'REJECTED',
            reasonCode: reasonCode,
            ...(reason ? { reason } : {}),
            reviewedAt: now.toISOString(),
            reviewedByUserId: user.sub,
          };
    const next: PhotoReviews = { ...readPhotoReviews(capture.photoReviews), [fieldId]: review };
    const derived = deriveCaptureStatus(gatingCameraFieldIds(schema, merged), next);

    const data: Prisma.VisibilityCaptureUncheckedUpdateInput = {
      status: derived,
      photoReviews: next as unknown as Prisma.InputJsonValue,
      reviewedAt: now,
      // Whole-capture rejection columns are reserved for reject-ALL; per-photo reasons live
      // inside photoReviews. Only stamp the final approver when the capture is fully APPROVED.
      rejectionReason: null,
      rejectionReasonCode: null,
      ...(derived === 'APPROVED' ? { approvedByUserId: user.sub } : {}),
      // Visibility campaigns: a Gifsy decision that moves a HELD capture out of "waiting for review" clears the hold.
      // A capture that was never held (every tenant without campaigns) gets no extra keys → identical write.
      ...(capture.holdAt && derived !== 'SUBMITTED' ? HOLD_CLEARED : {}),
    };
    const base = this.eventBase(capture, user, now);
    const events: ReviewEventInput[] = [
      {
        ...base,
        action: decision === 'APPROVED' ? 'PHOTO_APPROVED' : 'PHOTO_REJECTED',
        statusAfter: derived,
        fieldId,
        fieldLabel: field.label ?? null,
        reasonCode: decision === 'REJECTED' ? reasonCode : overridesRejection ? APPROVE_OVERRIDE_REASON_CODE : null,
        reason:
          decision === 'REJECTED'
            ? reason ?? null
            : overridesRejection
              ? `Approved over an earlier rejection of: ${field.label ?? fieldId}`
              : null,
      },
    ];
    // The capture just moved INTO Needs re-take → record the result explicitly.
    if (derived === 'CHANGES_REQUESTED' && capture.status !== 'CHANGES_REQUESTED') {
      events.push({ ...base, action: 'CHANGES_REQUESTED_RESULT', statusAfter: derived });
    }
    const updated = await this.persistReview(capture, data, events);
    // Campaign captures only (campaignId is never set without the switch): the rep hears "Re-take needed" — once (S11:
    // not again when the capture was already REJECTED / CHANGES_REQUESTED).
    if (derived === 'CHANGES_REQUESTED' && capture.status !== 'CHANGES_REQUESTED' && capture.status !== 'REJECTED') {
      await this.notifyRetakeNeeded(capture);
    }
    return this.decisionParity(capture.clientId, { capture: updated });
  }

  /**
   * Approve-ALL (D12): approve every submitted photo and set the capture APPROVED (satisfies
   * the window, D7). REFUSED while any present photo is REJECTED (it must be re-captured
   * first). For a single-photo capture this is byte-identical to the pre-per-photo approve.
   *
   * APPROVE-OVERRIDE (tenant-scoped, `visibilityConfig.allowApproveOverride`): when the tenant switch is ON and the
   * request explicitly carries `overrideRejected: true` (+ the `expectedVersion` the reviewer saw), a CHANGES_REQUESTED
   * or REJECTED capture whose photo(s) are REJECTED is approved anyway — every present photo becomes APPROVED and the
   * status is derived exactly as a normal approve (same write, same row, so every downstream reads it identically). The
   * history event is the normal CAPTURE_APPROVED_ALL marked with APPROVE_OVERRIDE_REASON_CODE + the overridden photos.
   * Switch OFF or flag absent → exactly today's refusal (same text).
   */
  async approve(user: JwtPayload, captureId: string, opts: ApproveCaptureOptions = {}) {
    this.assertGifsy(user);
    const capture = await this.loadCapture(user, captureId);
    await this.assertEnabled(capture.clientId);
    await this.assertGifsyMayDecide(capture.clientId);
    return this.decisionParity(capture.clientId, await this.approveCore(user, capture, opts));
  }

  /**
   * Client audit path (/v1/visibility/audit — Visibility Auditor / head office; an assumed Gifsy is view-only there and
   * never reaches this). The CALLER (VisibilityAuditService) has already run every gate (role, grant, visibility on,
   * PHOTO_APPROVAL, campaigns on, Gifsy refused, hold rules) on this freshly loaded row (standing or campaign capture). Never an override; records actorRole; the auditor grant is
   * re-checked FOR SHARE inside the write transaction via `ctx.lockInTx`.
   */
  async approveAsClient(user: JwtPayload, capture: ReviewCaptureRow, ctx: ClientReviewContext) {
    return this.approveCore(user, capture, { overrideRejected: false }, ctx);
  }

  /** The shared approve-ALL body (Gifsy + client paths). `client` absent = the Gifsy path, exactly as before. */
  private async approveCore(
    user: JwtPayload,
    capture: ReviewCaptureRow,
    opts: ApproveCaptureOptions,
    client?: ClientReviewContext,
  ) {
    if (capture.status === 'APPROVED') {
      throw new BadRequestException('This capture is already approved.');
    }

    const { schema, merged } = await this.resolveReviewContext(capture);
    const present = presentCameraFieldIds(schema, merged);
    const reviews = readPhotoReviews(capture.photoReviews);
    const rejectedPresent = present.filter((id) => reviews[id]?.status === 'REJECTED');
    let overridden: string[] = [];
    if (rejectedPresent.length > 0) {
      // The switch is consulted ONLY when the request explicitly asks for an override — a normal approve (every
      // tenant, Deoleo included) never reads it and is refused with exactly today's text.
      const ov = opts.overrideRejected === true ? await this.approveOverrideConfig(capture.clientId) : null;
      if (!ov?.allowed) {
        throw new BadRequestException(PHOTO_REJECTED_APPROVE_MESSAGE);
      }
      if (capture.status !== 'CHANGES_REQUESTED' && capture.status !== 'REJECTED') {
        // SUBMITTED (the rep re-took photos since) or any other state: nothing to override on this version.
        throw new ConflictException(OVERRIDE_STALE_MESSAGE);
      }
      this.assertOverrideViewCurrent(capture, schema, merged, reviews, opts);
      // Owner 2026-12-23: only while the capture's window is still open (same closed rule as the queue / report).
      this.assertOverrideWindowOpen(capture.windowKey, ov.frequencyPerMonth, ov.graceDays);
      overridden = rejectedPresent;
    }

    const now = new Date();
    const next: PhotoReviews = { ...reviews };
    for (const id of present) {
      next[id] = { status: 'APPROVED', reviewedAt: now.toISOString(), reviewedByUserId: user.sub };
    }

    // Derive the final status (don't force APPROVED): if a photo that is REQUIRED for this outlet
    // now (e.g. a `requiredWhen __subProgram__` photo made required by a post-submit sub-program
    // change) was never captured, it isn't in `present` → not approved → the capture stays SUBMITTED
    // instead of satisfying the window without it. For a complete capture this derives APPROVED, so
    // a single-photo / fully-present capture behaves exactly as the old approve-ALL.
    const derived = deriveCaptureStatus(gatingCameraFieldIds(schema, merged), next);
    // Audit #3: an override must actually APPROVE the capture. If it would not (a required photo was never captured),
    // refuse and write NOTHING — no photo decisions flipped, no event, no approver change.
    if (overridden.length > 0 && derived !== 'APPROVED') {
      throw new BadRequestException(OVERRIDE_MISSING_PHOTO_MESSAGE);
    }
    const updated = await this.persistReview(capture, {
      status: derived,
      reviewedAt: now,
      rejectionReason: null,
      rejectionReasonCode: null,
      ...(derived === 'APPROVED' ? { approvedByUserId: user.sub } : {}),
      photoReviews: Object.keys(next).length
        ? (next as unknown as Prisma.InputJsonValue)
        : Prisma.JsonNull,
      // Visibility campaigns: a decision clears a hold — but only when it actually moves the capture out of "waiting"
      // (S6: an approve that leaves it SUBMITTED because a required photo is missing keeps the hold). Never-held capture
      // (every tenant without campaigns) → no keys.
      ...(capture.holdAt && derived !== 'SUBMITTED' ? HOLD_CLEARED : {}),
    }, [
      overridden.length > 0
        ? {
            ...this.eventBase(capture, user, now, client?.actorRole),
            action: 'CAPTURE_APPROVED_ALL',
            statusAfter: derived,
            reasonCode: APPROVE_OVERRIDE_REASON_CODE,
            reason: `Approved over an earlier rejection of: ${overridden
              .map((id) => (schema?.fields ?? []).find((f) => f.id === id)?.label || id)
              .join(', ')}`,
          }
        : { ...this.eventBase(capture, user, now, client?.actorRole), action: 'CAPTURE_APPROVED_ALL', statusAfter: derived },
    ], client?.lockInTx ? { lockInTx: client.lockInTx } : {});
    return { capture: updated };
  }

  /**
   * Reject-ALL (D12): reject every submitted photo with a controlled reason code (+ optional
   * free text) and set the capture REJECTED — the explicit whole-capture reject that re-opens
   * the window so the rep resubmits a new version (D11). For a single-photo capture this is
   * byte-identical to the pre-per-photo reject.
   */
  async reject(user: JwtPayload, captureId: string, reasonCode: string, reason?: string) {
    this.assertGifsy(user);
    if (!(VISIBILITY_REJECT_REASONS as readonly string[]).includes(reasonCode)) {
      throw new BadRequestException(
        `reasonCode must be one of: ${VISIBILITY_REJECT_REASONS.join(', ')}`,
      );
    }
    const capture = await this.loadCapture(user, captureId);
    await this.assertEnabled(capture.clientId);
    await this.assertGifsyMayDecide(capture.clientId);
    return this.decisionParity(capture.clientId, await this.rejectCore(user, capture, reasonCode, reason));
  }

  /**
   * Client audit path reject (see approveAsClient — the caller ran every gate and validated reasonCode). Records
   * actorRole; the auditor grant is re-checked FOR SHARE inside the write transaction via `ctx.lockInTx`.
   */
  async rejectAsClient(
    user: JwtPayload,
    capture: ReviewCaptureRow,
    reasonCode: string,
    reason: string | undefined,
    ctx: ClientReviewContext,
  ) {
    return this.rejectCore(user, capture, reasonCode, reason, ctx);
  }

  /** The shared reject-ALL body (Gifsy + client paths). `client` absent = the Gifsy path, exactly as before. */
  private async rejectCore(
    user: JwtPayload,
    capture: ReviewCaptureRow,
    reasonCode: string,
    reason?: string,
    client?: ClientReviewContext,
  ) {
    if (!(VISIBILITY_REJECT_REASONS as readonly string[]).includes(reasonCode)) {
      throw new BadRequestException(
        `reasonCode must be one of: ${VISIBILITY_REJECT_REASONS.join(', ')}`,
      );
    }
    if (capture.status === 'APPROVED') {
      throw new BadRequestException('An approved capture cannot be rejected.');
    }

    const { schema, merged } = await this.resolveReviewContext(capture);
    const present = presentCameraFieldIds(schema, merged);
    const now = new Date();
    const next: PhotoReviews = { ...readPhotoReviews(capture.photoReviews) };
    for (const id of present) {
      next[id] = {
        status: 'REJECTED',
        reasonCode,
        ...(reason ? { reason } : {}),
        reviewedAt: now.toISOString(),
        reviewedByUserId: user.sub,
      };
    }

    const updated = await this.persistReview(capture, {
      status: 'REJECTED',
      rejectionReasonCode: reasonCode,
      rejectionReason: reason ?? null,
      approvedByUserId: user.sub,
      reviewedAt: now,
      photoReviews: Object.keys(next).length
        ? (next as unknown as Prisma.InputJsonValue)
        : Prisma.JsonNull,
      // Visibility campaigns: a decision clears a hold. Never-held capture (every tenant without campaigns) → no keys.
      ...(capture.holdAt ? HOLD_CLEARED : {}),
    }, [{
      ...this.eventBase(capture, user, now, client?.actorRole),
      action: 'CAPTURE_REJECTED_ALL',
      statusAfter: 'REJECTED',
      reasonCode,
      reason: reason ?? null,
    }], client?.lockInTx ? { lockInTx: client.lockInTx } : {});
    // Campaign captures only (campaignId is never set without the switch): the rep hears "Re-take needed" — once (S11:
    // a capture that was already REJECTED / CHANGES_REQUESTED has already been told).
    if (capture.status !== 'REJECTED' && capture.status !== 'CHANGES_REQUESTED') {
      await this.notifyRetakeNeeded(capture);
    }
    return { capture: updated };
  }

  /**
   * Client audit path "On hold" (Visibility Auditor / head office). NOT a status: the capture stays SUBMITTED and gets
   * holdAt / holdByUserId / holdReason + a CAPTURE_ON_HOLD event (with actorRole). The caller (VisibilityAuditService)
   * has run every gate incl. "only pending, not already held" and the reason rules. Same lost-update guard as a decision
   * (a concurrent approve / re-take → 409, nothing written). The submission photoReviews mirror is skipped (no photo
   * decision changes). Every CLIENT_ADMIN of the tenant is notified (in-app + push).
   */
  async holdAsClient(user: JwtPayload, capture: ReviewCaptureRow, reason: string, ctx: ClientReviewContext) {
    if (capture.status !== 'SUBMITTED') throw new BadRequestException(HOLD_ONLY_PENDING_MESSAGE);
    if (capture.holdAt) throw new BadRequestException(HOLD_ALREADY_MESSAGE);
    const now = new Date();
    const updated = await this.persistReview(
      capture,
      { holdAt: now, holdByUserId: user.sub, holdReason: reason },
      [{
        ...this.eventBase(capture, user, now, ctx.actorRole),
        action: 'CAPTURE_ON_HOLD',
        statusAfter: 'SUBMITTED',
        reason,
      }],
      { mirrorSubmission: false, ...(ctx.lockInTx ? { lockInTx: ctx.lockInTx } : {}) },
    );
    await this.notifyHeldToClientAdmins(capture, user, reason);
    return { capture: updated };
  }

  // ── Visibility campaigns: notifications (campaign captures only; best-effort, never fail the decision) ──────────

  /**
   * True when the capture's tenant carries the LASTING campaign marker (hasCampaignScopeConfig — switch on, or
   * campaignHistory, or recorded periods; owner 2027-01-02: after a switch-off the client keeps reviewing, so hold →
   * client admins and reject / re-take → rep keep going). For standing AND campaign captures alike (owner 2027-01-01).
   * A tenant that never switched on (Bajaj) → false: nothing is sent (one cached settings read).
   */
  private async isCampaignCapture(capture: { clientId: string; campaignId?: string | null }): Promise<boolean> {
    if (!this.notifications) return false;
    try {
      return hasCampaignScopeConfig((await this.tenantSettings.getEffectiveSettings(capture.clientId)).visibilityConfig);
    } catch {
      return false;
    }
  }

  private async pushInApp(userId: string, subject: string, body: string, url: string): Promise<void> {
    if (!this.notifications) return;
    try {
      await this.notifications.writeInApp({ userId, subject, body, url });
      await this.notifications.enqueue({ userId, channel: 'PUSH', subject, body, variables: { url } });
    } catch (e) {
      this.notifyLogger.warn(`[visibility-audit] notification failed for ${userId}: ${(e as Error)?.message ?? e}`);
    }
  }

  /**
   * "Re-take needed" to the capturing rep after a reject / a move into Needs re-take — only while the rep can still
   * re-take (the window is open). After the month ended nothing is sent: the reviewer was warned instead.
   */
  private async notifyRetakeNeeded(capture: ReviewCaptureRow): Promise<void> {
    if (!(await this.isCampaignCapture(capture))) return;
    try {
      const freq = (await this.tenantSettings.getEffectiveSettings(capture.clientId)).visibilityConfig.frequencyPerMonth ?? 1;
      if (windowClosedSafe(capture.windowKey, new Date(), freq)) return;
      if (!capture.submittedBySalesUserId) {
        this.notifyLogger.warn(`[visibility-audit] capture ${capture.id} has no capturing rep — no re-take notification sent`);
        return;
      }
      const rep = await this.prisma.salesUser.findFirst({
        where: { id: capture.submittedBySalesUserId, clientId: capture.clientId },
        select: { userId: true },
      });
      if (!rep?.userId) {
        // S11: said, never silent — the rep has no login to notify.
        this.notifyLogger.warn(
          `[visibility-audit] capture ${capture.id}: rep ${capture.submittedBySalesUserId} has no user login — no re-take notification sent`,
        );
        return;
      }
      // S5 (2027-01-02): name the STREAM (an outlet can have a standing AND a campaign capture the same month) and deep-link
      // to it — `?outletId=` for a standing capture, `&campaignId=` added for a campaign capture.
      const campaignId = capture.campaignId ?? null;
      // Standing → "Standing visibility"; campaign → `campaign "<name>"` (a missing row → just "campaign").
      let streamWords = `${STANDING_CAMPAIGN_LABEL} visibility`;
      if (campaignId) {
        const c = await this.prisma.visibilityCampaign.findFirst({
          where: { id: campaignId, clientId: capture.clientId },
          select: { name: true },
        });
        streamWords = c?.name ? `campaign "${c.name}"` : 'campaign';
      }
      const url =
        `/sales/visibility?outletId=${encodeURIComponent(capture.outletId)}` +
        (campaignId ? `&campaignId=${encodeURIComponent(campaignId)}` : '');
      await this.pushInApp(
        rep.userId,
        RETAKE_NEEDED_SUBJECT,
        `Outlet ${capture.outletCode}${capture.outletName ? ` (${capture.outletName})` : ''} — ${streamWords}: the visibility photo was not accepted. Please take it again this month.`,
        url,
      );
    } catch (e) {
      this.notifyLogger.warn(`[visibility-audit] re-take notification failed for ${capture.id}: ${(e as Error)?.message ?? e}`);
    }
  }

  /** Every ACTIVE CLIENT_ADMIN of the tenant: "a capture is waiting for head office". */
  private async notifyHeldToClientAdmins(capture: ReviewCaptureRow, actor: JwtPayload, reason: string): Promise<void> {
    if (!(await this.isCampaignCapture(capture))) return;
    try {
      const admins = await this.prisma.user.findMany({
        where: { clientId: capture.clientId, role: 'CLIENT_ADMIN', status: 'ACTIVE', deletedAt: null },
        select: { id: true },
      });
      const body =
        `${actor.name ?? 'An auditor'} put outlet ${capture.outletCode}${capture.outletName ? ` (${capture.outletName})` : ''} ` +
        `on hold: ${reason}`;
      for (const a of admins) {
        if (a.id === actor.sub) continue; // the head-office user who held it does not notify themselves
        await this.pushInApp(a.id, HOLD_NOTIFY_SUBJECT, body, `/admin/visibility-audit?capture=${encodeURIComponent(capture.id)}`);
      }
    } catch (e) {
      this.notifyLogger.warn(`[visibility-audit] hold notification failed for ${capture.id}: ${(e as Error)?.message ?? e}`);
    }
  }

  // ── Admin queue: list + detail (D12) ──────────────────────────────────────────

  async adminListCaptures(user: JwtPayload, q: AdminListCapturesQueryDto) {
    this.assertGifsy(user);
    await this.assertEnabled(user.clientId);

    const page = q.page ?? 1;
    const limit = q.limit ?? 50;

    const where: Prisma.VisibilityCaptureWhereInput = { clientId: user.clientId };
    if (q.windowKey) where.windowKey = q.windowKey;
    if (q.status) where.status = q.status;
    if (q.outletCode) where.outletCode = q.outletCode;

    // Additive `windowClosed` (IST, the tenant's frequency): the queue shows a re-take / rejection left when its window
    // closed as "Not approved — window closed" — the same words as the report screen + Excel (plainStatusOf).
    const cfg = (await this.tenantSettings.getEffectiveSettings(user.clientId)).visibilityConfig;
    const freq = cfg.frequencyPerMonth ?? 1;
    // Q4 + two capture streams (owner 2027-01-01), campaign-scope tenants ONLY (switch on or recorded periods): Gifsy is
    // view-only (top-level `reviewReadOnlyReason`), and a standing outlet in a live campaign has TWO captures for the
    // same window (standing + campaign) → every row carries its stream (`campaignId` + `campaignName`, "Standing" for
    // campaignId null) so the two are never confused. Every other tenant (Bajaj): no extra select, no extra key.
    const campaignScoped = hasCampaignScopeConfig(cfg);

    const [rows, total] = await Promise.all([
      this.prisma.visibilityCapture.findMany({
        where,
        select: {
          ...(campaignScoped ? { campaignId: true } : {}),
          id: true,
          outletId: true,
          outletCode: true,
          outletName: true,
          windowKey: true,
          status: true,
          currentVersion: true,
          geoFenceOk: true,
          distanceMeters: true,
          captureAccuracy: true,
          capturedAt: true,
          receivedAt: true,
          rejectionReasonCode: true,
          // Per-photo review map so the queue can badge partial/changes-requested captures.
          photoReviews: true,
          submittedBy: { select: { id: true, employeeCode: true } },
          // The outlet's programme / sub-programme (reviewer context) — flattened below.
          outlet: { select: { programName: true, programCategory: true, state: true, zone: true } },
        },
        // Oldest first (owner 2026-12-09): the review queue works first-come-first-served; id breaks timestamp ties
        // so paging is stable.
        orderBy: [{ receivedAt: 'asc' }, { id: 'asc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.visibilityCapture.count({ where }),
    ]);
    const now = new Date();

    let streamOf: ((campaignId: string | null | undefined) => { campaignId: string | null; campaignName: string }) | null =
      null;
    if (campaignScoped) {
      const ids = [
        ...new Set(rows.map((r) => (r as { campaignId?: string | null }).campaignId).filter((x): x is string => !!x)),
      ];
      const campaigns = ids.length
        ? await this.prisma.visibilityCampaign.findMany({
            where: { id: { in: ids }, clientId: user.clientId },
            select: { id: true, name: true },
          })
        : [];
      const names = new Map(campaigns.map((c) => [c.id, c.name]));
      // A campaign row that no longer exists is said so — never a blank name (same words as the audit queue).
      streamOf = (id) => ({
        campaignId: id ?? null,
        campaignName: id ? (names.get(id) ?? 'Unknown campaign') : STANDING_CAMPAIGN_LABEL,
      });
    }

    return {
      // Additive: programName / programCategory flattened from the live outlet master
      // (Outlet.programName = programme, Outlet.programCategory = sub-programme).
      captures: rows.map(({ outlet, ...r }) => ({
        ...r,
        ...outletProgram(outlet),
        windowClosed: windowClosedSafe(r.windowKey, now, freq),
        ...(streamOf ? streamOf((r as { campaignId?: string | null }).campaignId) : {}),
      })),
      pagination: { page, limit, total, pages: Math.ceil(total / limit) },
      ...(campaignScoped ? { reviewReadOnlyReason: GIFSY_VIEW_ONLY_MESSAGE } : {}),
    };
  }

  /**
   * Single-capture detail: captured values + media view paths (auth-gated
   * `/v1/visibility/captures/media?key=`) + geo (distance/geoFenceOk) + submission
   * history + duplicate matches (other captures in this tenant sharing an image hash).
   */
  async adminGetCapture(user: JwtPayload, captureId: string) {
    this.assertGifsy(user);
    return this.captureDetail(user.clientId, captureId, { gifsy: true });
  }

  /**
   * The single-capture detail WITHOUT the Gifsy role check — for VisibilityAuditService only, which has already run
   * its own gates (role + grant + visibility on + PHOTO_APPROVAL + campaigns on) for `clientId`. Same object as
   * adminGetCapture.
   */
  async captureDetailForClient(clientId: string, captureId: string) {
    return this.captureDetail(clientId, captureId);
  }

  private async captureDetail(
    clientId: string,
    captureId: string,
    /** The Gifsy review dialog (adminGetCapture) — NOT the client audit path (captureDetailForClient). */
    opts: { gifsy?: boolean } = {},
  ) {
    const capture = await this.prisma.visibilityCapture.findFirst({
      where: { id: captureId, clientId },
      include: {
        // Additive: each version's submitter name (the per-photo attempts history shows who took each attempt).
        submissions: { orderBy: { version: 'desc' }, include: { submittedBy: { select: { user: { select: { name: true } } } } } },
        imageHashes: { select: { hash: true } },
        submittedBy: { select: { id: true, employeeCode: true } },
        approvedBy: { select: { id: true, name: true } },
        outlet: { select: { programName: true, programCategory: true, state: true, zone: true } },
      },
    });
    if (!capture) throw new NotFoundException('Capture not found.');
    await this.assertEnabled(capture.clientId);
    const { outlet: captureOutlet, ...fullRow } = capture;

    // Per-photo geo-fence: the SAME policy the capture verdict uses (geo-fence.helper), so a badge can never disagree
    // with the verdict. Outlet-master tenants (Bajaj, features.outletMasterGeo): outlet-master coordinates (guarded by
    // isUsableReference), forced 200 m, accuracy buffer. Every other tenant: the outlet owner-partner's latest
    // APPROVED KYC board-photo geo + the tenant's configured radius, no buffer (exactly as before).
    const config = (await this.tenantSettings.getEffectiveSettings(capture.clientId)).visibilityConfig;
    // Visibility campaigns: form resolution, label fallback, review-history columns (event actorRole), photo history AND
    // the stream display keys all follow the LASTING campaign marker (hasCampaignScopeConfig — owner 2027-01-02: a
    // switch-off changes nothing about how a past capture is shown). A tenant without it (Bajaj) gets exactly the
    // pre-campaign detail.
    const campaignsOn = hasCampaignScopeConfig(config);
    // The form the capture was taken against: its campaign's form version on a campaigns tenant (switch off → the
    // tenant form version, exactly as before — same rule as the capture service + the Excel export).
    // A campaign capture is ALWAYS rendered against its campaign form when the tenant has campaign history (also after a
    // switch-off) — same rule as the Excel export; Bajaj (no history, campaignId null) → the tenant form as before.
    const schema = await this.resolveFormSnapshot(
      capture.clientId,
      capture.formVersion,
      campaignsOn ? capture.campaignId : null,
    );
    // DISPLAY keys (capture campaignId + hold columns, `campaign` + `hold`) follow hasCampaignScopeConfig: a tenant
    // switched OFF with recorded campaign periods still has two captures per outlet-month (standing + campaign), so the
    // detail must say which stream it is. No switch, no periods (Bajaj) → stripped exactly as before.
    const campaignDisplay = hasCampaignScopeConfig(config);
    const captureRow = campaignDisplay ? fullRow : stripCampaignColumns(fullRow);
    const campaignExtra = campaignDisplay ? await this.campaignDetailExtra(capture) : {};
    const fencePolicy = await this.photoFencePolicy(capture.clientId, capture.outletId, config.geoFence.radiusMeters);
    // Per-photo review state (VISIBILITY-PER-PHOTO-APPROVAL) — attach each CAMERA field's
    // review (APPROVED/REJECTED/null=pending) so the FE can render per-photo controls.
    const reviews = readPhotoReviews(capture.photoReviews);
    const media = this.extractMedia(capture.formValues, schema, fencePolicy).map((m) => ({ ...m, review: reviews[m.fieldId] ?? null }));
    const geo = this.extractGeo(capture.formValues, schema, fencePolicy);
    // Labels for the "Captured values" list: the capture's own form version first; the current form is read ONLY when
    // some stored key is missing from that snapshot (or there is no snapshot) — never an extra read otherwise.
    let fieldLabels = capturedFieldLabels(capture.formValues, schema, null);
    const storedKeys =
      capture.formValues && typeof capture.formValues === 'object' && !Array.isArray(capture.formValues)
        ? Object.keys(capture.formValues)
        : [];
    if (storedKeys.some((k) => !(k in fieldLabels))) {
      // Campaign capture: the label fallback is ITS campaign's current published form, never the tenant form.
      const current = campaignsOn && isCampaignCaptureRef(capture)
        ? await resolveCampaignFormVersion(this.prisma, capture.clientId, capture.campaignId as string)
        : await this.prisma.visibilityForm.findUnique({
            where: { clientId: capture.clientId },
            select: { formSchema: true },
          });
      fieldLabels = capturedFieldLabels(
        capture.formValues,
        schema,
        current ? (current.formSchema as unknown as VisibilityFormSchema) : null,
      );
    }

    const dupMatches = await this.findDuplicateMatches(
      capture.clientId,
      capture.id,
      capture.imageHashes.map((h) => h.hash),
      campaignDisplay,
    );
    // An imported old-app capture (photos under /vendor-import/): its approvedBy is only the admin who ran
    // the import — the review is shown as the old app's approval, never as that admin's (B1).
    const imported = isImportedVisibilityCapture(capture.formValues);
    const { reviewHistory, lastReview } = await this.loadReviewHistory(
      capture.clientId,
      capture.id,
      capture.currentVersion,
      imported,
      campaignsOn,
    );
    const photoHistory = await this.capturePhotoHistory(capture, schema, reviewHistory, imported, campaignsOn);
    // Visibility Guide (display only, D1/D2): what this outlet was expected to photograph in the CAPTURE's month.
    // Only for a client with an ENABLED guide — every other client gets no `guide` key (Deoleo byte-identical).
    // D-F3: a failed guide read never fails the review detail — the guide is omitted and `guideError: true` tells the
    // dialog to show "Guide couldn't load" (logged as an error; never a silent omission).
    let guide: GuideResolution | null = null;
    let guideError = false;
    try {
      guide = await this.captureGuide(capture, captureOutlet, schema);
    } catch (err) {
      guideError = true;
      this.guideLogger.error(
        `Visibility guide read failed for client ${capture.clientId}, capture ${capture.id}: ${(err as Error)?.message ?? err}`,
      );
    }

    return {
      capture: {
        ...captureRow,
        // Additive: the outlet's programme / sub-programme for the review header.
        ...outletProgram(captureOutlet),
        // Imported old-app capture → never expose the importing admin as the approver.
        imported,
        // Additive: the capture's window has closed (IST, tenant frequency) → a re-take / rejection is final.
        windowClosed: windowClosedSafe(capture.windowKey, new Date(), config.frequencyPerMonth ?? 1),
        ...(imported ? { approvedBy: null, approvedByUserId: null } : {}),
        photoReviews: reviews,
        media,
        geo,
        // Additive: formValues key → label (snapshot → current form); a key absent here has no known label.
        fieldLabels,
        geoFence: {
          geoFenceOk: capture.geoFenceOk,
          distanceMeters: capture.distanceMeters,
          captureLat: capture.captureLat,
          captureLng: capture.captureLng,
          captureAccuracy: capture.captureAccuracy,
        },
        duplicateMatches: dupMatches,
        // Permanent review timeline (newest first) + the latest review decision of the
        // CURRENT version (header "Reviewed by <name> on <date>"; null = not reviewed yet).
        reviewHistory,
        lastReview,
        // Additive (owner 2026-12-22): per photo field, every photo it held this window (oldest → newest) with its
        // decision, reason, reviewer and view path — the review dialog's "Previous attempts" comparison.
        photoHistory,
        ...(guide ? { guide } : {}),
        ...(guideError ? { guideError: true } : {}),
        // Additive, tenant-scoped: present ONLY when the tenant's approve-override switch is ON (the review dialog then
        // offers "Approve anyway"); absent for every other tenant → byte-identical detail. Display only — approve()
        // re-checks the switch fresh.
        ...(config?.allowApproveOverride === true ? { allowApproveOverride: true } : {}),
        // Additive, tenant-scoped (owner 2027-01-01): present ONLY when the switch is ON, the window has closed and the
        // tenant's override grace is still running — the dialog then keeps "Approve anyway" enabled and says until when
        // (IST dates 'YYYY-MM-DD'). Absent otherwise → byte-identical detail. approve() re-checks fresh.
        ...(() => {
          if (config?.allowApproveOverride !== true) return {};
          const freq = config.frequencyPerMonth ?? 1;
          const grace = overrideGraceDaysOf(config);
          const now = new Date();
          if (grace === 0 || !windowClosedSafe(capture.windowKey, now, freq)) return {};
          if (overrideGraceOverSafe(capture.windowKey, now, freq, grace)) return {};
          const d = overrideGraceDates(capture.windowKey, freq, grace);
          return { overrideGrace: { windowClosedOn: d.closedOn, allowedUntil: d.graceUntil } };
        })(),
        // Additive, campaign-scope tenants only (switch on or recorded periods): { campaign: { id, name } | null, hold }.
        ...campaignExtra,
        // Q4 (owner 2027-01-01), Gifsy detail on a campaign-scope tenant ONLY (switch on or recorded periods): Gifsy can
        // view but not decide (approve / reject / photo-review → 403 with the same words). Absent for every other tenant
        // (Bajaj byte-identical) and never on the client audit path.
        ...(opts.gifsy && hasCampaignScopeConfig(config) ? { reviewReadOnlyReason: GIFSY_VIEW_ONLY_MESSAGE } : {}),
      },
    };
  }

  /** Campaign tenants only: the capture's campaign (id + name) and its hold (who / when / why). */
  private async campaignDetailExtra(capture: {
    clientId: string;
    campaignId?: string | null;
    holdAt?: Date | null;
    holdByUserId?: string | null;
    holdReason?: string | null;
  }): Promise<{
    campaign: { id: string; name: string } | null;
    hold: { heldAt: string; heldBy: { id: string; name: string | null; role: string | null }; reason: string } | null;
  }> {
    const campaign = capture.campaignId
      ? await this.prisma.visibilityCampaign.findFirst({
          where: { id: capture.campaignId, clientId: capture.clientId },
          select: { id: true, name: true },
        })
      : null;
    let hold: { heldAt: string; heldBy: { id: string; name: string | null; role: string | null }; reason: string } | null =
      null;
    if (capture.holdAt) {
      const by = capture.holdByUserId
        ? await this.prisma.user.findFirst({ where: { id: capture.holdByUserId }, select: { id: true, name: true, role: true } })
        : null;
      hold = {
        heldAt: new Date(capture.holdAt).toISOString(),
        heldBy: { id: capture.holdByUserId ?? '', name: by?.name ?? null, role: by?.role ?? null },
        reason: capture.holdReason ?? '',
      };
    }
    return { campaign: campaign ?? null, hold };
  }

  /**
   * The guide resolution for one capture: month = `windowKey.slice(0,7)` (the capture's own month — D4: past months
   * keep their rule), the outlet's LIVE state / programme / sub-programme, and the CAMERA fields that apply to this
   * capture (visible AND required-or-present, in form order) against its own form snapshot. null = no enabled guide.
   */
  private async captureGuide(
    capture: { clientId: string; windowKey: string; formValues: Prisma.JsonValue | null },
    outlet: { programName: string | null; programCategory: string | null; state?: string | null } | null | undefined,
    schema: VisibilityFormSchema | null,
  ): Promise<GuideResolution | null> {
    const month = typeof capture.windowKey === 'string' ? capture.windowKey.slice(0, 7) : '';
    if (!isGuideMonth(month)) return null; // windowKey is always YYYY-MM-Pn; never 500 the review detail on a bad row
    const stored =
      capture.formValues && typeof capture.formValues === 'object' && !Array.isArray(capture.formValues)
        ? (capture.formValues as Record<string, unknown>)
        : {};
    const evalValues = { ...stored, ...outletContextValues({ programCategory: outlet?.programCategory ?? null, programName: outlet?.programName ?? null }) };
    // Cached per client (60 s, busted on guide writes); null = no / disabled guide → no `guide` key.
    return this.guide.resolveForOutlet(
      capture.clientId,
      { state: outlet?.state ?? null, programName: outlet?.programName ?? null, programCategory: outlet?.programCategory ?? null },
      month,
      guidePhotoFields(schema, evalValues, stored),
    );
  }

  /**
   * The per-photo attempts history for the admin detail (buildPhotoAttemptHistory, audience 'admin'): the capture's own
   * form first, then any older version's form (each distinct version read once); reviewer names from the events, else
   * (photoReviews fallback) the reviewer's current name — one user read, only for ids the events don't name.
   */
  private async capturePhotoHistory(
    capture: {
      id: string;
      clientId: string;
      currentVersion: number;
      formVersion: number;
      formValues: Prisma.JsonValue | null;
      photoReviews: Prisma.JsonValue | null;
      receivedAt?: Date | null;
      campaignId?: string | null;
      submissions?: Array<{
        version: number;
        formVersion: number;
        campaignId?: string | null;
        formValues: Prisma.JsonValue | null;
        photoReviews: Prisma.JsonValue | null;
        createdAt: Date;
        submittedBy?: { user?: { name?: string | null } | null } | null;
      }>;
    },
    schema: VisibilityFormSchema | null,
    events: HistoryEventRow[],
    imported: boolean,
    /** Visibility campaigns switch (captureDetail already read it); off → campaign columns are ignored. */
    campaignsOn = false,
  ): Promise<PhotoAttemptHistory[]> {
    const subs = capture.submissions ?? [];
    const otherSchemas: Array<VisibilityFormSchema | null> = [];
    if (!campaignsOn || (!isCampaignCaptureRef(capture) && !subs.some(isCampaignCaptureRef))) {
      // Switch off, or no campaign anywhere (every tenant without the switch): exactly the reads of before.
      const otherVersions = [...new Set(subs.map((s) => s.formVersion))].filter((v) => v !== capture.formVersion);
      for (const v of otherVersions) otherSchemas.push(await this.resolveFormSnapshot(capture.clientId, v));
    } else {
      // Visibility campaigns: each older attempt's form is keyed by (its campaignId, its formVersion) — a submission
      // carries its own campaignId; one without (taken before the outlet joined a campaign) is a tenant form version.
      const own = `${capture.campaignId ?? ''}:${capture.formVersion}`;
      const seen = new Set<string>([own]);
      for (const s of subs) {
        const k = `${s.campaignId ?? ''}:${s.formVersion}`;
        if (seen.has(k)) continue;
        seen.add(k);
        otherSchemas.push(await this.resolveFormSnapshot(capture.clientId, s.formVersion, s.campaignId));
      }
    }
    const named = new Set(events.filter((e) => e.actorName).map((e) => e.actorUserId).filter(Boolean) as string[]);
    const reviewerIds = new Set<string>();
    for (const blob of [capture.photoReviews, ...subs.map((s) => s.photoReviews)]) {
      for (const r of Object.values(readPhotoReviews(blob))) {
        if (r.reviewedByUserId && !named.has(r.reviewedByUserId)) reviewerIds.add(r.reviewedByUserId);
      }
    }
    const userNames = new Map<string, string>();
    if (reviewerIds.size > 0 && !imported) {
      const users =
        (await this.prisma.user.findMany({ where: { id: { in: [...reviewerIds] } }, select: { id: true, name: true } })) ?? [];
      for (const u of users) userNames.set(u.id, u.name);
    }
    return buildPhotoAttemptHistory(capture, cameraFieldsOf([schema, ...otherSchemas]), subs, events, {
      audience: 'admin',
      userNames,
      imported,
    });
  }

  /**
   * The capture's permanent review history (visibility_review_events), newest first. The actor's
   * name is the snapshot taken at the time; a row with no snapshot (backfill without a user match)
   * falls back to the user's CURRENT name, else null (the UI says "Unknown user" — never blank).
   */
  private async loadReviewHistory(
    clientId: string,
    captureId: string,
    currentVersion: number,
    imported = false,
    /** Visibility campaigns: include each event's actorRole (campaign tenants only — else the shape is unchanged). */
    withActorRole = false,
  ) {
    const found = await this.prisma.visibilityReviewEvent.findMany({
      where: { clientId, captureId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    // Deterministic newest-first order, incl. same-timestamp events (see compareEventsNewestFirst).
    const rows = [...found].sort(compareEventsNewestFirst).map((r) =>
      // Imported old-app capture: a review event is the old app's approval — no admin name / id, ever
      // (the backfill already writes it this way; this also covers any row that says otherwise).
      imported && r.action !== 'SUBMITTED' && r.action !== 'RESUBMITTED'
        ? { ...r, actorUserId: null, actorName: IMPORTED_REVIEW_ACTOR_LABEL }
        : r,
    );
    const missing = [
      ...new Set(rows.filter((r) => !r.actorName && r.actorUserId).map((r) => r.actorUserId as string)),
    ];
    const names = new Map<string, string>();
    if (missing.length > 0) {
      const users = await this.prisma.user.findMany({
        where: { id: { in: missing } },
        select: { id: true, name: true },
      });
      for (const u of users) names.set(u.id, u.name);
    }
    const reviewHistory = rows.map((r) => ({
      id: r.id,
      version: r.version,
      action: r.action,
      statusAfter: r.statusAfter,
      fieldId: r.fieldId,
      fieldLabel: r.fieldLabel,
      reasonCode: r.reasonCode,
      reason: r.reason,
      actorUserId: r.actorUserId,
      actorName: r.actorName ?? (r.actorUserId ? names.get(r.actorUserId) ?? null : null),
      backfilled: r.backfilled,
      createdAt: r.createdAt,
      ...(withActorRole ? { actorRole: r.actorRole ?? null } : {}),
    }));
    const latest = reviewHistory.find(
      (e) => e.version === currentVersion && e.action !== 'SUBMITTED' && e.action !== 'RESUBMITTED',
    );
    const lastReview = latest
      ? { actorName: latest.actorName, actorUserId: latest.actorUserId, at: latest.createdAt, action: latest.action }
      : null;
    return { reviewHistory, lastReview };
  }

  /**
   * Other captures (this tenant) sharing any of the given image hashes (dup flag). Campaign tenants (`withStream`:
   * switch on / recorded periods — owner sign-off 2027-01-01) also carry WHERE the photo was used before: the other
   * capture's stream — `campaignId` (null = standing) + `stream` ("Standing" or the campaign name) — next to its outlet
   * code and window. Bajaj (no campaign history) → exactly the old select + shape.
   */
  private async findDuplicateMatches(
    clientId: string,
    captureId: string,
    hashes: string[],
    withStream = false,
  ): Promise<
    Array<{ hash: string; captureId: string; outletCode: string; windowKey: string; campaignId?: string | null; stream?: string }>
  > {
    const unique = [...new Set(hashes.filter((h) => typeof h === 'string' && h.length > 0))];
    if (unique.length === 0) return [];

    const matches = await this.prisma.visibilityImageHash.findMany({
      where: { clientId, hash: { in: unique }, captureId: { not: captureId } },
      select: {
        hash: true,
        captureId: true,
        capture: {
          select: withStream ? { outletCode: true, windowKey: true, campaignId: true } : { outletCode: true, windowKey: true },
        },
      },
    });
    if (!withStream) {
      return matches.map((m) => ({
        hash: m.hash,
        captureId: m.captureId,
        outletCode: m.capture.outletCode,
        windowKey: m.capture.windowKey,
      }));
    }
    const ids = [
      ...new Set(
        matches.map((m) => (m.capture as { campaignId?: string | null }).campaignId).filter((x): x is string => !!x),
      ),
    ];
    const names = new Map(
      (ids.length
        ? await this.prisma.visibilityCampaign.findMany({ where: { clientId, id: { in: ids } }, select: { id: true, name: true } })
        : []
      ).map((c) => [c.id, c.name]),
    );
    return matches.map((m) => {
      const cid = (m.capture as { campaignId?: string | null }).campaignId ?? null;
      return {
        hash: m.hash,
        captureId: m.captureId,
        outletCode: m.capture.outletCode,
        windowKey: m.capture.windowKey,
        campaignId: cid,
        stream: cid ? (names.get(cid) ?? 'Unknown campaign') : STANDING_CAMPAIGN_LABEL,
      };
    });
  }

  // ── Form-snapshot + value extraction (mirror scheme extractMedia/extractGeo) ────

  /**
   * The form-version snapshot a capture was taken against (D11), for field typing.
   * Visibility campaigns: a capture taken under a campaign (campaignId set — only ever on a campaigns tenant) stores the
   * CAMPAIGN form's version → read VisibilityCampaignFormVersion; a missing snapshot is null (never the tenant form,
   * which is a different form with the same number). campaignId absent → exactly the tenant read of before.
   */
  private async resolveFormSnapshot(
    clientId: string,
    formVersion: number,
    campaignId?: string | null,
  ): Promise<VisibilityFormSchema | null> {
    if (isCampaignCaptureRef({ campaignId })) {
      const c = await getCampaignFormVersion(this.prisma, clientId, campaignId as string, formVersion);
      return c ? (c.formSchema as unknown as VisibilityFormSchema) : null;
    }
    const snap = await this.prisma.visibilityFormVersion.findUnique({
      where: { clientId_version: { clientId, version: formVersion } },
      select: { formSchema: true },
    });
    if (snap) return snap.formSchema as unknown as VisibilityFormSchema;
    const current = await this.prisma.visibilityForm.findUnique({
      where: { clientId },
      select: { formSchema: true },
    });
    return current ? (current.formSchema as unknown as VisibilityFormSchema) : null;
  }

  /**
   * CAMERA fields whose value is a stored key → an auth-gated view path.
   *
   * A stored value may be a bare object-key string OR `{ key, geo }` (per-photo geotag);
   * readMediaValue normalises both, so a bare-string capture surfaces exactly as before
   * (no geo, no status). Where a photo carries its own geo it is attached; a
   * fence-required photo additionally gets its per-photo fence status
   * (inside / outside / unverifiable) vs the outlet reference geo — computed by the
   * shared `evaluatePhotoFence` (never a re-implemented haversine).
   */
  private extractMedia(
    formValues: Prisma.JsonValue | null,
    schema: VisibilityFormSchema | null,
    fencePolicy: PhotoFencePolicy,
  ): Array<{
    fieldId: string;
    label: string;
    type: string;
    key: string;
    viewPath: string;
    geo?: GpsCapture;
    fenceStatus?: PhotoFenceStatus;
  }> {
    if (!formValues || typeof formValues !== 'object' || !schema) return [];
    const vals = formValues as Record<string, unknown>;
    const out: Array<{
      fieldId: string;
      label: string;
      type: string;
      key: string;
      viewPath: string;
      geo?: GpsCapture;
      fenceStatus?: PhotoFenceStatus;
    }> = [];
    for (const f of schema.fields ?? []) {
      if (!MEDIA_FIELD_TYPES.has(f.type)) continue;
      const { key, geo } = readMediaValue(vals[f.id]);
      if (!key) continue;
      const ref: {
        fieldId: string;
        label: string;
        type: string;
        key: string;
        viewPath: string;
        geo?: GpsCapture;
        fenceStatus?: PhotoFenceStatus;
      } = {
        fieldId: f.id,
        label: f.label,
        type: f.type,
        key,
        viewPath: `/v1/visibility/captures/media?key=${encodeURIComponent(key)}`,
      };
      if (geo) ref.geo = geo;
      // Only a fence-required photo gets a status; evaluatePhotoFence returns
      // 'unverifiable' when the photo has no geo OR there is no reference geo.
      if (f.geoFenceRequired === true) {
        ref.fenceStatus = classifyPhotoFence(geo ?? null, fencePolicy).status;
      }
      out.push(ref);
    }
    return out;
  }

  /** The per-photo fence policy for this capture's outlet — the capture verdict's own resolution (see above). */
  private async photoFencePolicy(clientId: string, outletId: string, configRadius: number): Promise<PhotoFencePolicy> {
    const client = await this.prisma.client.findUnique({ where: { id: clientId }, select: { features: true } });
    if ((client?.features as Record<string, unknown> | null)?.outletMasterGeo === true) {
      const outlet = await this.prisma.outlet.findFirst({
        where: { id: outletId, clientId },
        select: { latitude: true, longitude: true },
      });
      return outletMasterFencePolicy(outlet ?? {});
    }
    return {
      reference: await this.outletReferenceGeo(clientId, outletId),
      radiusMeters: configRadius,
      accuracyBuffer: false,
    };
  }

  /**
   * The outlet's reference geo for the per-photo fence — the SAME source the aggregate
   * capture-time fence uses: the outlet owner-partner's latest APPROVED KYC board-photo
   * geo (`Outlet.partnerId` → ChannelPartner.kycSubmissions.boardPhotoLat/Lng). Null when
   * the outlet has no partner or no approved board-photo geo (→ photos read 'unverifiable').
   */
  private async outletReferenceGeo(
    clientId: string,
    outletId: string,
  ): Promise<{ lat: number; lng: number } | null> {
    const outlet = await this.prisma.outlet.findFirst({
      where: { id: outletId, clientId },
      select: { partnerId: true },
    });
    const partnerId = outlet?.partnerId ?? null;
    if (!partnerId) return null;
    const partner = await this.prisma.channelPartner.findFirst({
      where: { id: partnerId, clientId },
      select: {
        kycSubmissions: {
          where: { status: 'APPROVED', boardPhotoLat: { not: null }, boardPhotoLng: { not: null } },
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: { boardPhotoLat: true, boardPhotoLng: true },
        },
      },
    });
    const sub = partner?.kycSubmissions?.[0];
    if (!sub || sub.boardPhotoLat == null || sub.boardPhotoLng == null) return null;
    return { lat: Number(sub.boardPhotoLat), lng: Number(sub.boardPhotoLng) };
  }

  /**
   * GPS_POINT values of the capture's OWN form snapshot (old form versions keep their pins).
   *
   * `usedForFence` mirrors the capture service's path choice: the capture-level VERDICT (geoFenceOk)
   * describes a GPS field ONLY on the legacy path — the form has no fence-required CAMERA field — and
   * only the FIRST GPS_POINT (the one extractCaptureGeo fences). Any other GPS field (e.g. a separate
   * "Geo tag" on a per-photo-fenced form) is informational (`usedForFence: false`), so the reviewer
   * never sees the photos' verdict presented as this pin's.
   *
   * EVERY GPS ref — the fenced one included — carries `ownDistanceMeters`: its OWN distance to the
   * same fence reference the per-photo badges use (null when the fence cannot measure it, or the
   * value is not a real fix). The capture-level stored distance / captureLat/Lng can NOT be used for
   * the fenced pin: on location-gate tenants the stored location is re-pointed to a representative
   * fix (visibility-capture.service firstRealFix: a new tagged photo → the submit-time captureGeo →
   * a GPS field), which can be a different fix from this field. The FE shows the stored location as
   * a separate "Capture location" pin when it differs from the fenced field's value.
   */
  private extractGeo(
    formValues: Prisma.JsonValue | null,
    schema: VisibilityFormSchema | null,
    fencePolicy: PhotoFencePolicy,
  ): Array<{ fieldId: string; label: string; value: unknown; usedForFence: boolean; ownDistanceMeters: number | null }> {
    if (!formValues || typeof formValues !== 'object' || !schema) return [];
    const vals = formValues as Record<string, unknown>;
    const fields = schema.fields ?? [];
    const perPhotoPath = fields.some((f) => f.type === 'CAMERA' && f.geoFenceRequired === true);
    const fencedGpsId = perPhotoPath ? null : (fields.find((f) => f.type === 'GPS_POINT')?.id ?? null);
    return fields
      .filter((f) => f.type === 'GPS_POINT' && vals[f.id] != null)
      .map((f) => {
        const value = vals[f.id];
        const pt = parseGpsPoint(value);
        let ownDistanceMeters: number | null = null;
        // A 0,0 / out-of-range "no location" value is not a fix → no distance (it would read as thousands of km).
        if (pt && isRealFix(pt)) {
          const rawAcc = value && typeof value === 'object' ? (value as Record<string, unknown>).accuracy : undefined;
          const geo: GpsCapture = { lat: pt.lat, lng: pt.lng };
          if (typeof rawAcc === 'number' && Number.isFinite(rawAcc)) geo.accuracy = rawAcc;
          ownDistanceMeters = fenceDistanceMeters(geo, fencePolicy);
        }
        return { fieldId: f.id, label: f.label, value, usedForFence: f.id === fencedGpsId, ownDistanceMeters };
      });
  }
}
