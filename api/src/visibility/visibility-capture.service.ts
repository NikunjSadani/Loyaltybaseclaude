import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Prisma, VisibilityCaptureStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { StorageService } from '../storage/storage.service';
import { TenantService } from '../tenant/tenant.service';
import {
  TenantSettingsService,
  VisibilityConfigSettings,
} from '../tenant/tenant-settings.service';
import { JwtPayload } from '../common/decorators/current-user.decorator';
import {
  descendantSalesUserIds,
  promotedActiveReportIds,
  SalesUserEdge,
} from '../sales/sales-hierarchy-access.helper';
import { loadSalesHierarchy } from '../sales/sales-hierarchy.loader';
import { VisibilityMediaService, uploaderSegment } from './visibility-media.service';
import { visibilityLocationRefusal } from './visibility-location.helper';
import {
  isLocationRequiredFor,
  isPhoneClockWrong,
  isRealFix,
  PHONE_CLOCK_WRONG_MESSAGE,
  recordFenceBlock,
} from '../common/location-gate.helper';
import {
  currentWindowKey,
  isWindowClosed,
  windowBoundsForKey,
  windowKeyForDate,
  windowsForMonth,
} from './visibility-window.helper';
import {
  validateSubmittedValues,
  parseGpsPoint,
  MEDIA_FIELD_TYPES,
  readMediaValue,
  readPhotoReviews,
  PhotoReviews,
  applicableCameraFields,
  recaptureMissingFields,
  RecaptureMissingFields,
  evaluateVisibleWhen,
} from './visibility-form.helper';
import { appendReviewEvents } from './visibility-review-events';
import { noteVisibilityPortalCapture } from './visibility-portal-go-live';
import {
  VisibilityFormSchema,
  GpsCapture,
  outletContextValues,
} from './visibility-types';
import {
  OUTLET_MASTER_GEOFENCE_RADIUS_M,
  outletMasterReference,
  outletMasterFencePolicy,
  classifyPhotoFence,
  fenceDisplayMeters,
  fenceRawDistanceMeters,
  outsideFenceMessage,
  PhotoFencePolicy,
} from './geo-fence.helper';
import {
  buildSalesCapturePhotos,
  captureRejectionDisplay,
  formValuesHoldKey,
  mediaKeyRefWhere,
  ownUploadMonth,
  SALES_PHOTO_CAPTURE_SELECT,
  SalesCapturePhotos,
  SalesPhotoCaptureRow,
  schemaHasFencePhoto,
} from './visibility-sales-photos';
import {
  buildPhotoAttemptHistory,
  buildRejectionPhotos,
  cameraFieldsOf,
  RejectionPhoto,
  salesPhotoReviews,
  SalesCaptureHistory,
} from './visibility-photo-history';
import { SubmitCaptureDto, ResubmitCaptureDto } from './dto/visibility-capture.dto';
import {
  outOfScopeReasonSelect,
  visibilityCampaignMembershipWhere,
  visibilityOutOfScopeReason,
  visibilityNotApplicable,
  visibilityUniverseBase,
  visibilityUniverseWhere,
  liveCaptureScopeConfig,
  withoutCampaignScope,
  withVisibilityProgramWhere,
} from './visibility-scope.helper';
import {
  CAMPAIGN_FORM_NOT_PUBLISHED_MESSAGE,
  CAMPAIGN_NOT_FOUND_MESSAGE,
  CAMPAIGN_STREAM_NEEDS_OUTLET_MESSAGE,
  CAMPAIGNS_OFF_MESSAGE,
  campaignOnlyOutletMessage,
  formatCampaignMonth,
  hasCampaignScopeConfig,
  isCampaignsOn,
  monthOfWindowKey,
  outletNotInCampaignMessage,
} from './campaigns/campaigns.contract';
import {
  campaignFormKey,
  isCampaignCaptureRef,
  loadCampaignFormSchemas,
  resolveCampaignFormVersion,
} from './campaigns/campaign-form.helper';

import { istMonthKey } from '../common/ist-date';
import { guidePhotoFields, isGuideFolderKey } from './visibility-guide.read';
import { VisibilityGuideService } from './visibility-guide.service';
import { isGuideMediaKey } from './visibility-guide.resolve';
import type { GuideResolution } from './visibility-guide.types';

/** 400 text when a capture photo field holds a Visibility Guide reference image key (prefixed with the field label). */
/** 503 text when the guide read fails (the rep sheet shows "Couldn't load the guide · Retry"; capture is never blocked). */
export const GUIDE_UNAVAILABLE_MESSAGE = "The guide couldn't load right now — try again.";

export const GUIDE_IMAGE_AS_PHOTO_MESSAGE = 'That photo is a guide reference image — take a new photo';

/** 409 text when a resubmit lost a race with a review of the same capture (lost-update guard). */
export const CAPTURE_JUST_REVIEWED_MESSAGE = 'This visit was just reviewed — reload';
/** Appended to a re-take refusal caused by the form changing after the phone loaded it (what the rep should do). */
export const RECAPTURE_REOPEN_HINT = 'If you can’t see that field, the form was changed — close and reopen this outlet to see the latest fields.';
/** Re-capture photo list refused on a tenant without photo-view levels (capture missing OR no longer re-capturable). */
export const RECAPTURE_PHOTOS_UNAVAILABLE =
  "Your last photos aren't available — this visit can no longer be re-taken. Close and reopen to refresh.";

/** Campaigns-on: 409 when an outlet has more than one live membership for the month (the overlap rule was broken). */
export function campaignMembershipConflictMessage(outletCode: string, month: string, names: string[]): string {
  const [a, b] = names;
  return (
    `Outlet ${outletCode} is in more than one live visibility campaign for ${formatCampaignMonth(month)} ` +
    `("${a}" and "${b}"). Ask head office to remove it from one of them, then capture again.`
  );
}
/** Campaigns-on: 409 when the outlet's live campaign changed between loading the form and saving the capture. */
export const CAMPAIGN_CHANGED_MESSAGE =
  "This outlet's visibility campaign changed while you were capturing. Close and reopen this outlet, then capture again.";

/** The capture columns added for campaigns — never sent to a tenant without the switch (payloads stay identical). */
const CAMPAIGN_CAPTURE_COLUMNS = ['campaignId', 'holdAt', 'holdByUserId', 'holdReason'] as const;

/** The outlet fields a capture needs (loadInScopeOutlet + the campaign-stream load — one shape). */
const CAPTURE_OUTLET_SELECT = {
  id: true,
  outletCode: true,
  name: true,
  partnerId: true,
  // Outlet-master coords — the geo-fence REFERENCE when the tenant's outletMasterGeo
  // feature is on (Bajaj). Nullable; a null → 'unverifiable' (allow, never block).
  latitude: true,
  longitude: true,
  // Sub-program (Design B) — the authoritative outlet attribute that drives
  // conditional capture fields (e.g. a `requiredWhen __subProgram__ == X` 2nd photo).
  programCategory: true,
  // APPLIES-TO program facet (visibility `programs` narrowing).
  programName: true,
  outletType: { select: { code: true } },
} as const;

/** One live campaign as the sales app shows it (instructions + reference images next to the outlet). */
export interface SalesCampaignCard {
  id: string;
  name: string;
  startMonth: string;
  endMonth: string;
  instructions: string | null;
  /** Reference images: the media key + its auth-gated view path. */
  sampleImages: Array<{ key: string; url: string }>;
}

/** Object-key tenant folder for all visibility media (mirrors VisibilityMediaService). */
const MEDIA_FOLDER_PREFIX = 'visibility-media/';
/** Skew (ms) beyond which the client-reported capturedAt vs server receivedAt is flagged. */
const CLOCK_SKEW_FLAG_MS = 10 * 60 * 1000;
/** GPS accuracy (metres) above which a capture is flagged "low accuracy". */
const LOW_ACCURACY_FLAG_M = 100;

/** The front-line sales roles (the media-stream tightening applies to these only). */
const SALES_ROLES: ReadonlySet<string> = new Set([
  'SALES_HO',
  'SALES_STATE_HEAD',
  'SALES_ASM',
  'SALES_SO',
  'SALES_ISR',
]);

/** 403 text for a sales photo the caller may not see (same words as the media stream's cross-tenant refusal). */
const NO_PHOTO_ACCESS = "You don't have access to this photo.";
/** Media-stream check caches (per instance): photo field ids per tenant, team reach per sales user. */
const PHOTO_FIELDS_TTL_MS = 60_000;
const REACH_TTL_MS = 60_000;
const CACHE_MAX_ENTRIES = 2_000;

/** Map.set with a hard size cap (cleared when full) — keeps the in-memory caches bounded. */
function boundedSet<K, V>(m: Map<K, V>, k: K, v: V): void {
  if (m.size >= CACHE_MAX_ENTRIES) m.clear();
  m.set(k, v);
}

/** A capture row read with SALES_PHOTO_CAPTURE_SELECT (sales photo view). */
type SalesPhotoCaptureWithForm = SalesPhotoCaptureRow & { outletId: string; formVersion: number };

/** One stored version of a capture as the sales photo reads select it (readCaptureSubmissions). */
type CaptureSubmissionRow = {
  captureId: string;
  version: number;
  formValues: Prisma.JsonValue | null;
  createdAt: Date;
  submittedBy: { user: { name: string } | null } | null;
};

/** Per-outlet capture state for the sales listing (D8/D13). */
export type CaptureUiState = 'due' | 'awaiting' | 'approved' | 'rejected' | 'late';

/** The caller's resolved sales identity (id + level code). */
interface CallerSalesUser {
  id: string;
  levelCode: string;
}

/** Parsed capture geo taken from the submitted GPS field. */
interface CaptureGeo {
  lat: number | null;
  lng: number | null;
  accuracy: number | null;
  capturedAt: Date | null;
}

/**
 * VisibilityCaptureService — the sales-facing capture surface for the Visibility
 * (POSM) feature (Stream B, design D6/D7/D8/D10/D11).
 *
 * A rep sees the in-scope outlets in their downline and, if their sales level is
 * allowed, captures a per-window photo+geo proof. Submit computes the window key at
 * write time (IST), enforces the geo-fence against the outlet's KYC board-photo
 * reference geo, records image hashes for the duplicate flag, and — inside ONE
 * transaction — enforces first-approved-wins + append-only versioning (reject →
 * resubmit bumps the version). Every path is gated on `visibilityEnabled` +
 * capture-mode PHOTO_APPROVAL; capture additionally on allowed-level + downline reach.
 *
 * Clone-and-adapt of scheme-enrollment.service.ts (submit/resubmit versioning + reach
 * model) keyed by (outlet, window) instead of a roster row. Does NOT import/modify the
 * scheme module.
 */
@Injectable()
export class VisibilityCaptureService {
  private readonly guideLogger = new Logger('VisibilityGuideRead');

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly tenant: TenantService,
    private readonly tenantSettings: TenantSettingsService,
    private readonly media: VisibilityMediaService,
    private readonly guide: VisibilityGuideService,
  ) {}

  // ── Gates ─────────────────────────────────────────────────────────────────

  /** Master switch — every method 403s when the tenant is OFF (fail-closed). */
  private async assertEnabled(clientId: string): Promise<void> {
    if (!(await this.tenant.resolveVisibilityEnabled(clientId))) {
      throw new ForbiddenException('Visibility is not enabled for this tenant.');
    }
  }

  /** Capture only applies in PHOTO_APPROVAL mode (AMOUNT_UPLOAD is a separate path). */
  private async assertPhotoMode(clientId: string): Promise<void> {
    const mode = await this.tenant.resolveVisibilityCaptureMode(clientId);
    if (mode !== 'PHOTO_APPROVAL') {
      throw new ForbiddenException(
        'Visibility photo-approval mode is not active for this tenant.',
      );
    }
  }

  private async getConfig(clientId: string): Promise<VisibilityConfigSettings> {
    const settings = await this.tenantSettings.getEffectiveSettings(clientId);
    return settings.visibilityConfig;
  }

  /**
   * S2 (audit 2027-01-01): the config read FRESH (this instance's ≤5-min settings cache busted first) — for the writes
   * that must see the campaigns switch as it is NOW (submit / resubmit → persistCapture, and the sales form the capture
   * sheet renders). Without it a capture right after the switch turned on (on another instance) would be taken as a
   * non-campaign capture with the tenant form. Same value for every other tenant — just one fresh settings read.
   */
  private async getConfigFresh(clientId: string): Promise<VisibilityConfigSettings> {
    this.tenantSettings.invalidate(clientId);
    return this.getConfig(clientId);
  }

  private freqOf(config: VisibilityConfigSettings): number {
    return config.frequencyPerMonth;
  }

  // ── Visibility campaigns (visibilityConfig.campaigns === true ONLY — every helper below is unused otherwise) ──

  /** The outlets' ACTIVE campaign memberships covering `month` (+ the campaign card fields). */
  private async liveMemberships(
    db: Pick<Prisma.TransactionClient, 'visibilityCampaignOutlet'>,
    clientId: string,
    outletIds: string[],
    month: string,
  ) {
    if (outletIds.length === 0) return [];
    return db.visibilityCampaignOutlet.findMany({
      where: { clientId, outletId: { in: outletIds }, ...visibilityCampaignMembershipWhere(month) },
      select: {
        outletId: true,
        campaignId: true,
        campaign: {
          select: { id: true, name: true, startMonth: true, endMonth: true, instructions: true, sampleImageKeys: true },
        },
      },
      orderBy: { addedAt: 'asc' },
    });
  }

  /** The campaign as the sales app shows it. */
  private campaignCard(c: {
    id: string;
    name: string;
    startMonth: string;
    endMonth: string;
    instructions: string | null;
    sampleImageKeys: Prisma.JsonValue;
  }): SalesCampaignCard {
    const keys = Array.isArray(c.sampleImageKeys)
      ? c.sampleImageKeys.filter((k): k is string => typeof k === 'string' && k.length > 0)
      : [];
    return {
      id: c.id,
      name: c.name,
      startMonth: c.startMonth,
      endMonth: c.endMonth,
      instructions: c.instructions ?? null,
      sampleImages: keys.map((key) => ({ key, url: `/v1/visibility/captures/media?key=${encodeURIComponent(key)}` })),
    };
  }

  // ── Capture STREAMS (owner 2027-01-01) ──────────────────────────────────────────────────────────────────────────
  // A standing outlet that is also in a live campaign for month M is captured TWICE that month: the STANDING stream
  // (campaignId null, tenant form) and the CAMPAIGN stream (campaignId = that campaign, its published form). One capture
  // per (outlet, window, stream) — enforced by the two partial unique indexes (migration 20270101110000).

  /** A request's stream value → a campaign id, or null (= standing). Empty / non-string → standing. */
  private streamOf(raw: unknown): string | null {
    return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : null;
  }

  /** Switch off: a campaign stream is refused (400) — every tenant without the switch only has the standing stream. */
  private assertStreamAllowed(config: VisibilityConfigSettings, stream: string | null): void {
    if (stream && !isCampaignsOn(config)) throw new BadRequestException(CAMPAIGNS_OFF_MESSAGE);
  }

  /**
   * The capture-row where-clause of ONE stream. Tenants with campaign scope information (switch on, or recorded
   * campaign periods) → `{ campaignId: <stream> }` (standing = null); every other tenant (Bajaj — every row is
   * standing) → `{}`, so its queries are exactly the 3-key lookups of before.
   */
  private captureStreamWhere(config: VisibilityConfigSettings, stream: string | null): { campaignId?: string | null } {
    return hasCampaignScopeConfig(config) ? { campaignId: stream } : {};
  }

  /** The campaign (this tenant) of a stream, with its card fields — 404 when unknown. */
  private async streamCampaign(clientId: string, campaignId: string) {
    const c = await this.prisma.visibilityCampaign.findFirst({
      where: { id: campaignId, clientId },
      select: { id: true, name: true, startMonth: true, endMonth: true, instructions: true, sampleImageKeys: true },
    });
    if (!c) throw new NotFoundException(CAMPAIGN_NOT_FOUND_MESSAGE);
    return c;
  }

  /** The outlet's ACTIVE membership of ONE campaign covering `month` (null when none). */
  private async streamMembership(
    db: Pick<Prisma.TransactionClient, 'visibilityCampaignOutlet'>,
    clientId: string,
    outletId: string,
    campaignId: string,
    month: string,
  ) {
    return db.visibilityCampaignOutlet.findFirst({
      where: { clientId, outletId, campaignId, ...visibilityCampaignMembershipWhere(month) },
      select: { id: true },
    });
  }

  /** The outlet-level guards of the scope (tenant, not deleted / deactivated, KYC-approved, not Parked…) — no type. */
  private outletGuardsWhere(clientId: string, config: VisibilityConfigSettings): Prisma.OutletWhereInput {
    const { outletType: _t, ...guards } = visibilityUniverseBase(clientId, config.outletScope);
    void _t;
    return guards;
  }

  /** The current window's month (IST) — the month a stream's campaign membership is judged for. */
  private currentStreamMonth(config: VisibilityConfigSettings): string {
    return monthOfWindowKey(currentWindowKey(new Date(), this.freqOf(config)));
  }

  /**
   * True when the outlet may be captured in this stream now (decided in the DB): standing → THE standing scope
   * (withoutCampaignScope — Bajaj: the same config object, exactly today's query); a campaign → the outlet-level guards
   * AND a live membership of THAT campaign for the current window's month.
   */
  private async isOutletInStreamScope(
    clientId: string,
    outletId: string,
    config: VisibilityConfigSettings,
    stream: string | null,
  ): Promise<boolean> {
    if (!stream || !isCampaignsOn(config)) return this.isOutletInScope(clientId, outletId, withoutCampaignScope(config));
    const row = await this.prisma.outlet.findFirst({
      where: {
        AND: [
          { id: outletId },
          this.outletGuardsWhere(clientId, config),
          {
            visibilityCampaignOutlets: {
              some: { campaignId: stream, ...visibilityCampaignMembershipWhere(this.currentStreamMonth(config)) },
            },
          },
        ],
      },
      select: { id: true },
    });
    return !!row;
  }

  /** The campaign's PUBLISHED photo form (what a campaign capture is validated against + stores). Unpublished → 400. */
  private async campaignPublishedForm(
    db: Prisma.TransactionClient | PrismaService,
    clientId: string,
    campaignId: string,
  ): Promise<{ formSchema: VisibilityFormSchema; version: number }> {
    const f = await resolveCampaignFormVersion(db as Prisma.TransactionClient, clientId, campaignId);
    if (!f) throw new BadRequestException(CAMPAIGN_FORM_NOT_PUBLISHED_MESSAGE);
    return { formSchema: f.formSchema as unknown as VisibilityFormSchema, version: f.version };
  }

  /**
   * Switch off: a capture row WITHOUT the campaign columns (campaignId / hold*) so every response is byte-identical to
   * before the columns existed. Same object when none of the keys is present. Switch on: the row unchanged.
   */
  private stripCampaignColumns<T extends object>(row: T, config: VisibilityConfigSettings): T {
    if (isCampaignsOn(config) || !row || typeof row !== 'object') return row;
    if (!CAMPAIGN_CAPTURE_COLUMNS.some((k) => Object.prototype.hasOwnProperty.call(row, k))) return row;
    const out = { ...(row as Record<string, unknown>) };
    for (const k of CAMPAIGN_CAPTURE_COLUMNS) delete out[k];
    return out as T;
  }

  /**
   * Sales-safe read of the tenant's ACTIVE capture form schema (D9). GIFSY owns form
   * authoring (`GET /form` is GIFSY-only); this is the read a rendering rep needs to draw
   * the capture form. Gated identically to the capture path (enabled + PHOTO_APPROVAL) and
   * requires a sales user. Returns null when no form has been published yet.
   */
  async getSalesForm(
    user: JwtPayload,
    /** Campaign stream only: the outlet the sheet is for (its membership of the campaign is checked). Ignored otherwise. */
    outletId?: string,
    /** The capture STREAM (campaigns-on tenants): absent / empty = standing (tenant form); a campaign id = its form. */
    campaignIdRaw?: string | null,
  ): Promise<{ formSchema: VisibilityFormSchema; version: number; campaignId?: string } | null> {
    await this.assertEnabled(user.clientId);
    await this.assertPhotoMode(user.clientId);
    const caller = await this.requireCallerSalesUser(user);
    const config = await this.getConfigFresh(user.clientId);
    const stream = this.streamOf(campaignIdRaw);
    this.assertStreamAllowed(config, stream);
    if (stream) {
      // CAMPAIGN stream: the campaign's published form — the one submit validates this stream against. The outlet must
      // be in the caller's team and a live member of THIS campaign for the current window's month.
      if (typeof outletId !== 'string' || !outletId) throw new BadRequestException(CAMPAIGN_STREAM_NEEDS_OUTLET_MESSAGE);
      const reach = await this.reachOutletIds(user.clientId, caller.id);
      if (!reach.has(outletId)) throw new ForbiddenException('This outlet is not within your team.');
      const outlet = await this.prisma.outlet.findFirst({
        where: { id: outletId, clientId: user.clientId, deletedAt: null },
        select: { id: true },
      });
      if (!outlet) throw new NotFoundException('Outlet not found.');
      const campaign = await this.streamCampaign(user.clientId, stream);
      const m = await this.streamMembership(this.prisma, user.clientId, outletId, stream, this.currentStreamMonth(config));
      if (!m) throw new BadRequestException(outletNotInCampaignMessage(campaign.name));
      const f = await this.campaignPublishedForm(this.prisma, user.clientId, stream);
      return { formSchema: f.formSchema, version: f.version, campaignId: stream };
    }
    // STANDING stream (and every tenant without the switch): the tenant form — exactly today's read.
    const form = await this.prisma.visibilityForm.findUnique({
      where: { clientId: user.clientId },
      select: { formSchema: true, version: true },
    });
    if (!form) return null;
    return {
      formSchema: form.formSchema as unknown as VisibilityFormSchema,
      version: form.version,
    };
  }

  /**
   * H2 — sales-reachable capture-photo upload. A rep needs a stored object key to put in
   * a CAMERA field, but the only upload used to be the GIFSY-only admin `/media` route.
   * Gated identically to the capture path (enabled + PHOTO_APPROVAL + a sales user), then
   * delegates to the shared media service, which tenant-folders the key under the caller's
   * clientId (so L1's ownership check later passes for this rep's own uploads).
   */
  async uploadCaptureMedia(user: JwtPayload, file: Express.Multer.File) {
    await this.assertEnabled(user.clientId);
    await this.assertPhotoMode(user.clientId);
    await this.requireCallerSalesUser(user);
    // Sales photo view tenants: the key carries the uploader (u/<userId>) so the media stream can prove a not-yet-
    // submitted photo is the caller's own (fail-closed check). Every other tenant: exactly today's key.
    const config = await this.getConfig(user.clientId);
    if ((config.salesPhotoViewLevels ?? []).length > 0) {
      return this.media.uploadMedia(user, file, { ownerFolder: true });
    }
    return this.media.uploadMedia(user, file);
  }

  // ── Caller / reach resolution ───────────────────────────────────────────────

  /** The caller's SalesUser (id + level code) or a 403 — visibility is sales-captured (D8). */
  private async requireCallerSalesUser(user: JwtPayload): Promise<CallerSalesUser> {
    const su = await this.prisma.salesUser.findFirst({
      where: { userId: user.sub, clientId: user.clientId, deletedAt: null },
      select: { id: true, hierarchyLevel: { select: { code: true } } },
    });
    if (!su) {
      throw new ForbiddenException('Only sales users may capture visibility.');
    }
    return { id: su.id, levelCode: su.hierarchyLevel.code };
  }

  /** G3: deleted-aware tenant edges — the reach walks THROUGH a soft-deleted manager (never returns them). */
  private async loadSalesEdges(clientId: string): Promise<SalesUserEdge[]> {
    return loadSalesHierarchy(this.prisma, clientId);
  }

  /** The set of outletIds the caller's downline currently holds an active assignment to. */
  private async reachOutletIds(clientId: string, callerId: string): Promise<Set<string>> {
    const edges = await this.loadSalesEdges(clientId);
    const subtree = [...descendantSalesUserIds(callerId, edges)];
    const assignments = await this.prisma.salesUserAssignment.findMany({
      where: { salesUserId: { in: subtree }, unassignedAt: null, outletId: { not: null } },
      select: { outletId: true },
    });
    const ids = new Set<string>();
    for (const a of assignments) if (a.outletId) ids.add(a.outletId);
    return ids;
  }

  // ── Sales: eligible outlets + current-window status (D8/D13) ─────────────────

  /**
   * The caller's IN-SCOPE downline outlets with their current-window capture state.
   *
   * Scope = outletType.code ∈ config.outletScope, addressable (not deleted/deactivated,
   * isActive), AND in the caller's downline (active assignment to a subtree rep). A rep
   * whose level ∈ config.allowedSalesLevels may capture (canCapture true); everyone else
   * is VIEW-ONLY (D8) — they still see status but canCapture=false.
   */
  async getSalesEligible(user: JwtPayload) {
    await this.assertEnabled(user.clientId);
    const config = await this.getConfig(user.clientId);

    // Caller identity + DIRECT reports (the manager-only "Team Member" filter options) in ONE
    // read — mirrors sales.service getMyOutlets. A leaf rep has no subordinates → members [] →
    // the FE hides the filter.
    const callerSu = await this.prisma.salesUser.findFirst({
      where: { userId: user.sub, clientId: user.clientId, deletedAt: null },
      select: {
        id: true,
        hierarchyLevel: { select: { code: true } },
        subordinates: {
          where: { isActive: true, deletedAt: null },
          select: { id: true, employeeCode: true, user: { select: { name: true } } },
          orderBy: { employeeCode: 'asc' },
        },
      },
    });
    if (!callerSu) {
      throw new ForbiddenException('Only sales users may capture visibility.');
    }
    const caller: CallerSalesUser = {
      id: callerSu.id,
      levelCode: callerSu.hierarchyLevel.code,
    };

    const levelAllowed = config.allowedSalesLevels.includes(caller.levelCode);
    // Sales photo view (tenant-scoped): a top-level flag ONLY when on for this caller's level — the photos themselves
    // load on demand per capture (GET sales/captures/:id/photos), never in this list. Absent → byte-identical.
    const photoFlag = this.canViewPhotos(config, caller.levelCode) ? { photoView: true as const } : {};
    // Photo-view tenant but this level is not listed → per-row `ownCapture` marks the caller's own captures (A3).
    const ownCaptureFlag =
      (config.salesPhotoViewLevels ?? []).length > 0 && !this.canViewPhotos(config, caller.levelCode);
    const now = new Date();
    const freq = this.freqOf(config);
    const windowKey = currentWindowKey(now, freq);
    const { startDay, endDay } = windowBoundsForKey(windowKey, freq);
    const windowClosed = isWindowClosed(windowKey, now, freq);

    // Hierarchy edges loaded ONCE (reused for the subtree reach + each direct report's
    // submitter sub-tree) — the SAME walk getMyOutlets uses, no N+1.
    // G3: deleted-aware (loadSalesHierarchy) — the reach and each member's branch pass THROUGH a deleted SO.
    const edges = await loadSalesHierarchy(this.prisma, user.clientId);
    const userIdBySalesUserId = new Map(edges.map((e) => [e.id, e.userId]));

    // G3 Team-Member filter: a REMOVED (deleted) direct report's ACTIVE reports are PROMOTED to selectable
    // members under the caller — the same rule as the Outlets screen (SalesService.getMyOutlets). F2: an
    // inactive report is never walked through. F8: direct reports first (their existing employeeCode
    // order), then promoted ones in WALK order — the same promoted order as the Team / Outlets screens.
    const promotedIds = promotedActiveReportIds(callerSu.id, edges);
    const promotedRows = promotedIds.length
      ? await this.prisma.salesUser.findMany({
          where: { id: { in: promotedIds }, clientId: user.clientId, deletedAt: null, isActive: true },
          select: { id: true, employeeCode: true, user: { select: { name: true } } },
        })
      : [];
    const pos = new Map(promotedIds.map((id, i) => [id, i]));
    const promoted = (Array.isArray(promotedRows) ? promotedRows : []).sort(
      (a, b) => (pos.get(a.id) ?? 0) - (pos.get(b.id) ?? 0),
    );
    const directMembers = [...(callerSu.subordinates ?? []), ...promoted];

    // Each DIRECT report enriched with the login-User ids of that report PLUS their whole
    // downline (submitterUserIds). The Team Member filter matches an outlet whose assignedUserId
    // is anywhere in that sub-tree — the SAME sub-tree semantics as the Outlets-screen member
    // filter. Each member's branch is a slice of the caller's own subtree (descendantSalesUserIds
    // walks DOWN only), so a manager can never filter another manager's team.
    const members = directMembers.map((sub) => ({
      id: sub.id,
      name: sub.user?.name ?? '',
      submitterUserIds: [...descendantSalesUserIds(sub.id, edges)]
        .map((id) => userIdBySalesUserId.get(id))
        .filter((v): v is string => !!v),
    }));

    // Active assignments across the caller's subtree → reach outletIds + the rep each outlet is
    // assigned to (assignedUserId = that rep's login-User id — the member-filter key). Same
    // scoping as reachOutletIds, plus the assignee's userId so the FE can filter by member.
    const subtree = [...descendantSalesUserIds(caller.id, edges)];
    const assignments = await this.prisma.salesUserAssignment.findMany({
      where: { salesUserId: { in: subtree }, unassignedAt: null, outletId: { not: null } },
      select: { outletId: true, salesUser: { select: { userId: true } } },
    });
    const reach = new Set<string>();
    const assignedUserIdByOutlet = new Map<string, string | null>();
    for (const a of assignments) {
      if (!a.outletId) continue;
      reach.add(a.outletId);
      // First active assignment wins (an outlet normally has exactly one).
      if (!assignedUserIdByOutlet.has(a.outletId)) {
        assignedUserIdByOutlet.set(a.outletId, a.salesUser?.userId ?? null);
      }
    }

    // Visibility campaigns (switch on ONLY): the window's month — campaign outlets of that month are ADDED to the
    // standing ones (owner 2027-01-01, additive model).
    const campaignsOn = isCampaignsOn(config);
    const campaignMonth = monthOfWindowKey(windowKey);

    // An empty standing scope still lists the campaign outlets on a campaigns tenant.
    if (reach.size === 0 || (config.outletScope.length === 0 && !campaignsOn)) {
      return {
        windowKey,
        window: { startDay, endDay },
        levelAllowed,
        ...photoFlag,
        members,
        outlets: [],
      };
    }

    const outlets = await this.prisma.outlet.findMany({
      // THE single in-scope rule (visibilityUniverseBase — shared with the report / dashboards / digest) ∩ the
      // caller's reach. APPLIES-TO (D12): programs/subPrograms narrow the type scope (no-op when neither is set).
      // Campaigns on: OR the outlets in a live campaign for this window's month (switch off → the exact call of before).
      where: campaignsOn
        ? withVisibilityProgramWhere(
            { ...visibilityUniverseBase(user.clientId, config.outletScope), id: { in: [...reach] } },
            config,
            { month: campaignMonth },
          )
        : withVisibilityProgramWhere(
            { ...visibilityUniverseBase(user.clientId, config.outletScope), id: { in: [...reach] } },
            // Switched off: never the campaign outlets (a kept switch-off month, S2) — Bajaj: the same config object.
            liveCaptureScopeConfig(config),
          ),
      select: {
        id: true,
        outletCode: true,
        name: true,
        zone: true,
        state: true,
        // Program (e.g. Unnati/SAMT/BSC) — drives the sales Visibility list's Program filter.
        programName: true,
        // Drives the Sub-Program conditional-photo clause on the capture form (__subProgram__).
        programCategory: true,
        outletType: { select: { code: true, name: true } },
      },
      orderBy: { name: 'asc' },
    });

    const captures = await this.prisma.visibilityCapture.findMany({
      where: {
        clientId: user.clientId,
        windowKey,
        outletId: { in: outlets.map((o) => o.id) },
        // Switched off but campaign periods recorded: the standing stream only (a campaign capture taken earlier this
        // month is not this list's row). Bajaj (no campaign config) / switch on → no key (on: both streams are read).
        ...(!campaignsOn && hasCampaignScopeConfig(config) ? { campaignId: null } : {}),
      },
      select: {
        outletId: true,
        id: true,
        status: true,
        currentVersion: true,
        rejectionReason: true,
        // Reject requires a CODE; the words are optional — the code is what the rep is shown when no words were given.
        rejectionReasonCode: true,
        // The form the capture was taken against — labels the flagged photos of a CHANGES_REQUESTED capture.
        formVersion: true,
        // Per-photo review map — on a CHANGES_REQUESTED capture the rep needs to know WHICH
        // photos to re-shoot (and why); the whole-capture rejectionReason is null for per-photo.
        photoReviews: true,
        // A3 UX: on a photo-view tenant a caller whose level is NOT listed still sees their OWN captures' photos (also
        // the photo-beside-reason submitter rule — only ever needed in exactly this case).
        ...(ownCaptureFlag ? { submittedBySalesUserId: true } : {}),
        // Campaigns on: the stream the capture belongs to (its form labels the flagged photos). Never selected when off.
        ...(campaignsOn ? { campaignId: true } : {}),
      },
    });
    // The capture of each ROW: switch off → keyed by outlet (one stream); on → by (outlet, stream).
    const streamKey = (outletId: string, campaignId: string | null) => (campaignId ? `${outletId}:${campaignId}` : outletId);
    const byRow = new Map(
      captures.map((c) => [
        campaignsOn ? streamKey(c.outletId, (c as { campaignId?: string | null }).campaignId ?? null) : c.outletId,
        c,
      ]),
    );
    // The ROWS: switch off → one per outlet (exactly the list of before). On → one STANDING row per outlet in the
    // standing scope, and one CAMPAIGN row per live membership (an outlet in both appears twice, each its own capture).
    type EligibleRow = { o: (typeof outlets)[number]; campaignId: string | null; card: SalesCampaignCard | null };
    let rows: EligibleRow[];
    if (!campaignsOn) {
      rows = outlets.map((o) => ({ o, campaignId: null, card: null }));
    } else {
      const ids = outlets.map((o) => o.id);
      // THE standing rule (withoutCampaignScope), decided by the DB, among the listed outlets.
      const standingIds = new Set(
        config.outletScope.length > 0 && ids.length > 0
          ? (
              (await this.prisma.outlet.findMany({
                where: withVisibilityProgramWhere(
                  { ...visibilityUniverseBase(user.clientId, config.outletScope), id: { in: ids } },
                  withoutCampaignScope(config),
                ),
                select: { id: true },
              })) ?? []
            ).map((r) => r.id)
          : [],
      );
      const ms = await this.liveMemberships(this.prisma, user.clientId, ids, campaignMonth);
      const campaignsByOutlet = new Map<string, Array<{ campaignId: string; card: SalesCampaignCard }>>();
      for (const m of ms) {
        const list = campaignsByOutlet.get(m.outletId) ?? [];
        if (!list.some((x) => x.campaignId === m.campaignId)) list.push({ campaignId: m.campaignId, card: this.campaignCard(m.campaign) });
        campaignsByOutlet.set(m.outletId, list);
      }
      rows = [];
      for (const o of outlets) {
        if (standingIds.has(o.id)) rows.push({ o, campaignId: null, card: null });
        for (const c of campaignsByOutlet.get(o.id) ?? []) rows.push({ o, campaignId: c.campaignId, card: c.card });
      }
    }
    // Flagged-photo labels: only CHANGES_REQUESTED captures need their form (one batched read for the few versions).
    const schemas = await this.schemasForCaptures(
      user.clientId,
      captures.filter((c) => c.status === 'CHANGES_REQUESTED'),
    );
    // Partial re-capture (owner 2026-12-12): the current-form fields a CHANGES_REQUESTED capture has no answer for
    // (e.g. a required field added after it was taken) — the phone shows them next to the flagged photos.
    const outletById = new Map(outlets.map((o) => [o.id, o]));
    const missingByCapture = await this.recaptureMissingFor(
      user.clientId,
      captures.filter((c) => c.status === 'CHANGES_REQUESTED'),
      schemas,
      // The SAME server outlet context the merge validates with (e.g. __subProgram__).
      (c) => outletContextValues(outletById.get(c.outletId) ?? {}),
    );
    // Photo beside the reason (owner 2026-12-22): sent-back captures this caller may view — every listed outlet is in
    // the caller's team and in scope, and every capture is in the current window, so the rule reduces to: the caller
    // submitted it, OR has a listed photo-view level, OR may re-capture it (capture level + photo-approval mode).
    const sentBack = captures.filter((c) => c.status === 'REJECTED' || c.status === 'CHANGES_REQUESTED');
    const photoMode =
      sentBack.length > 0 && levelAllowed
        ? (await this.tenant.resolveVisibilityCaptureMode(user.clientId)) === 'PHOTO_APPROVAL'
        : false;
    const viewOn = (config.salesPhotoViewLevels ?? []).length > 0;
    const listedLevel = this.canViewPhotos(config, caller.levelCode);
    const viewable = sentBack.filter(
      (c) =>
        (levelAllowed && photoMode) ||
        (viewOn && (listedLevel || (c as { submittedBySalesUserId?: string | null }).submittedBySalesUserId === caller.id)),
    );
    const rejectionSchemas = await this.schemasForCaptures(
      user.clientId,
      viewable.filter((c) => !schemas.has(c.id)),
    );
    for (const [k, v] of schemas) rejectionSchemas.set(k, v);
    const rejectionPhotos = await this.rejectionPhotosFor(user.clientId, viewable, rejectionSchemas);

    return {
      windowKey,
      window: { startDay, endDay },
      levelAllowed,
      ...photoFlag,
      members,
      outlets: rows.map(({ o, campaignId, card }) => {
        const cap = byRow.get(campaignsOn ? streamKey(o.id, campaignId) : o.id) ?? null;
        return {
          // Campaigns on ONLY: the row's stream (null = standing) + a unique row key (`<outletId>` standing,
          // `<outletId>:<campaignId>` campaign). Off → no keys (byte-identical payload).
          ...(campaignsOn ? { rowKey: streamKey(o.id, campaignId), campaignId } : {}),
          outletId: o.id,
          outletCode: o.outletCode,
          outletName: o.name,
          zone: o.zone,
          state: o.state,
          programName: o.programName ?? null,
          programCategory: o.programCategory ?? null,
          outletType: o.outletType,
          // The rep this outlet is assigned to (login-User id) — the Team Member filter key.
          assignedUserId: assignedUserIdByOutlet.get(o.id) ?? null,
          captureId: cap?.id ?? null,
          status: cap?.status ?? null,
          currentVersion: cap?.currentVersion ?? null,
          rejectionReason: cap?.rejectionReason ?? null,
          // Sales-safe: status / reason / date only (the reviewer's user id is admin-only).
          photoReviews: salesPhotoReviews(cap?.photoReviews ?? null),
          // Why it was sent back, resolved once (words, else the code's label; flagged photos + their reasons).
          ...captureRejectionDisplay(cap, cap ? schemas.get(cap.id) : null),
          // The rejected photo(s) to show beside the reason — only for a sent-back capture the caller may view.
          ...(cap && rejectionPhotos.has(cap.id) ? { rejectionPhotos: rejectionPhotos.get(cap.id)! } : {}),
          // Only when the capture lacks answers the current form needs — otherwise no new keys (unchanged payload).
          ...(cap && missingByCapture.get(cap.id) ? { recaptureMissing: missingByCapture.get(cap.id)! } : {}),
          windowState: this.deriveState(cap?.status ?? null, windowClosed),
          // canCapture (D8): allowed level AND in the caller's subtree (every listed
          // outlet is in-subtree, so this reduces to the level check).
          canCapture: levelAllowed,
          ...(ownCaptureFlag &&
          cap &&
          (cap as { submittedBySalesUserId?: string | null }).submittedBySalesUserId === caller.id
            ? { ownCapture: true as const }
            : {}),
          // Campaigns on: the row's campaign (instructions + reference images); null = the standing row. Off → no key.
          ...(campaignsOn ? { campaign: card } : {}),
        };
      }),
    };
  }

  /**
   * Per-outlet ALL windows of the CURRENT month, each with its capture status — the
   * outlet-view "Visibility — this period" card (D13). Authorizes the caller can see
   * the outlet (downline reach).
   */
  async getOutletStatus(
    user: JwtPayload,
    outletId: string,
    /** Campaigns-on tenants: the STREAM whose windows are shown — absent / empty = standing; a campaign id = that one. */
    campaignIdRaw?: string | null,
  ) {
    await this.assertEnabled(user.clientId);
    const config = await this.getConfig(user.clientId);
    const stream = this.streamOf(campaignIdRaw);
    this.assertStreamAllowed(config, stream);
    const caller = await this.requireCallerSalesUser(user);

    const reach = await this.reachOutletIds(user.clientId, caller.id);
    if (!reach.has(outletId)) {
      throw new ForbiddenException('This outlet is not within your team.');
    }

    const now = new Date();
    const freq = this.freqOf(config);
    const month = currentWindowKey(now, freq).slice(0, 7); // 'YYYY-MM'
    // Visibility campaigns (switch on ONLY): scope + the reason are judged per STREAM for this month.
    const campaignsOn = isCampaignsOn(config);
    // Campaign stream: the campaign (404 when unknown) — its card is shown even when the outlet is not a member.
    const streamCampaign = stream ? await this.streamCampaign(user.clientId, stream) : null;
    const outlet = await this.prisma.outlet.findFirst({
      where: { id: outletId, clientId: user.clientId, deletedAt: null },
      select: {
        id: true,
        outletCode: true,
        name: true,
        // The fields visibilityOutOfScopeReason reads (incl. the APPLIES-TO program facets) — not returned.
        // (Switch off → exactly OUT_OF_SCOPE_REASON_SELECT; on → + this month's live membership.)
        ...outOfScopeReasonSelect(liveCaptureScopeConfig(config), { month }),
        outletType: { select: { code: true, name: true } },
      },
    });
    if (!outlet) throw new NotFoundException('Outlet not found.');

    const windowKeys = windowsForMonth(month, freq);
    const levelAllowed = config.allowedSalesLevels.includes(caller.levelCode);
    // THE single in-scope rule (visibilityUniverseWhere — the same one submit enforces and the report counts),
    // decided by the database; the reason only explains a "no" in plain words.
    // Campaigns on: judged for THIS STREAM (standing → the standing scope; a campaign → the outlet-level guards + a live
    // membership of that campaign). Off → exactly the call of before.
    const inScope = campaignsOn
      ? await this.isOutletInStreamScope(user.clientId, outletId, config, stream)
      : await this.isOutletInScope(user.clientId, outletId, liveCaptureScopeConfig(config));
    // Campaigns on: the outlet's live campaigns this month (every campaign stream it has). Off → no read, no key.
    const liveCampaigns = campaignsOn
      ? (await this.liveMemberships(this.prisma, user.clientId, [outletId], month)).map((m) => this.campaignCard(m.campaign))
      : [];
    let notInScopeReason: string | null = null;
    if (!inScope) {
      if (!campaignsOn) {
        notInScopeReason =
          visibilityOutOfScopeReason(outlet, liveCaptureScopeConfig(config)) ?? 'This outlet is not in the visibility scope.';
      } else if (stream) {
        const member = liveCampaigns.some((c) => c.id === stream);
        // A member failing the outlet-level guards → that guard's words (the membership makes the type rule moot).
        notInScopeReason = member
          ? visibilityOutOfScopeReason(outlet, config, { month }) ?? 'This outlet is not in the visibility scope.'
          : outletNotInCampaignMessage(streamCampaign!.name);
      } else {
        // Standing stream: the standing rules; a campaign-only outlet is told where its capture lives.
        const standingReason = visibilityOutOfScopeReason(outlet, withoutCampaignScope(config));
        const guardReason = visibilityOutOfScopeReason(outlet, config, { month });
        notInScopeReason =
          liveCampaigns.length > 0 && guardReason === null
            ? campaignOnlyOutletMessage(liveCampaigns[0].name)
            : standingReason ?? 'This outlet is not in the visibility scope.';
      }
    }
    // Campaigns on: the STREAM's campaign card (null = the standing stream). Off → no key.
    const campaign = campaignsOn
      ? stream
        ? liveCampaigns.find((c) => c.id === stream) ?? this.campaignCard(streamCampaign!)
        : null
      : undefined;

    // Sales photo view (tenant-scoped): the caller's level is listed in salesPhotoViewLevels (reach was checked above).
    // OFF → the exact select + response of before (no new keys).
    const photoView = this.canViewPhotos(config, caller.levelCode);
    const captures: Array<{
      id: string;
      windowKey: string;
      status: VisibilityCaptureStatus;
      currentVersion: number;
      rejectionReason: string | null;
      rejectionReasonCode: string | null;
      formVersion: number;
      photoReviews: Prisma.JsonValue | null;
    }> = await this.prisma.visibilityCapture.findMany({
      // The STREAM's captures only (campaign config tenants); Bajaj → exactly the where of before.
      where: { clientId: user.clientId, outletId, windowKey: { in: windowKeys }, ...this.captureStreamWhere(config, stream) },
      select: photoView
        ? campaignsOn
          ? { ...SALES_PHOTO_CAPTURE_SELECT, campaignId: true }
          : SALES_PHOTO_CAPTURE_SELECT
        : {
            id: true,
            windowKey: true,
            status: true,
            currentVersion: true,
            rejectionReason: true,
            rejectionReasonCode: true,
            formVersion: true,
            photoReviews: true,
            // Photo-view tenant, level not listed: the caller's OWN sent-back capture still shows its photo by the reason.
            ...((config.salesPhotoViewLevels ?? []).length > 0 ? { submittedBySalesUserId: true } : {}),
            // Campaigns on: the capture's campaign (its form labels the photos). Never selected when off.
            ...(campaignsOn ? { campaignId: true } : {}),
          },
    });
    const byWindow = new Map(captures.map((c) => [c.windowKey, c]));
    // Each capture's form (≤ a month's windows — one batched read): labels the flagged photos of a CHANGES_REQUESTED
    // window; with photo view every capture's form is needed anyway, so it is read once and shared with the photo build.
    const rejectionSchemas = await this.schemasForCaptures(
      user.clientId,
      photoView ? captures : captures.filter((c) => c.status === 'CHANGES_REQUESTED'),
    );
    // Photo view: this outlet's stored versions read ONCE, shared by the photo strip and the photo-beside-reason build.
    const outletSubs =
      photoView && captures.length > 0 ? await this.readCaptureSubmissions(user.clientId, captures.map((c) => c.id)) : undefined;
    // The CURRENT version's photos per window (this month only — windowKeys above), built once per capture.
    const photosByWindow = photoView
      ? await this.salesPhotosFor(
          user.clientId,
          outletId,
          config,
          captures as unknown as SalesPhotoCaptureWithForm[],
          rejectionSchemas,
          outletSubs,
        )
      : null;
    // Photo beside the reason (owner 2026-12-22): a sent-back window's rejected photo(s), when the caller may view that
    // capture — the SAME rule as its current photos (assertSalesCaptureView): the outlet is in the caller's team
    // (checked above) and this month (windowKeys), AND the caller submitted it / has a listed level (photo-view tenants),
    // OR may re-capture it now (current window, capture level, outlet in scope, photo-approval mode).
    const sentBack = captures.filter((c) => c.status === 'REJECTED' || c.status === 'CHANGES_REQUESTED');
    const viewOn = (config.salesPhotoViewLevels ?? []).length > 0;
    const currentKey = currentWindowKey(now, freq);
    const recaptureOk =
      sentBack.some((c) => c.windowKey === currentKey) && levelAllowed && inScope
        ? (await this.tenant.resolveVisibilityCaptureMode(user.clientId)) === 'PHOTO_APPROVAL'
        : false;
    const viewable = sentBack.filter(
      (c) =>
        (recaptureOk && c.windowKey === currentKey) ||
        (viewOn && (photoView || (c as { submittedBySalesUserId?: string | null }).submittedBySalesUserId === caller.id)),
    );
    const missingSchemas = viewable.filter((c) => !rejectionSchemas.has(c.id));
    if (missingSchemas.length > 0) {
      for (const [k, v] of await this.schemasForCaptures(user.clientId, missingSchemas)) rejectionSchemas.set(k, v);
    }
    const rejectionPhotos = await this.rejectionPhotosFor(user.clientId, viewable, rejectionSchemas, outletSubs);

    return {
      ...(photoView ? { photoView: true as const } : {}),
      outlet: {
        outletId: outlet.id,
        outletCode: outlet.outletCode,
        outletName: outlet.name,
        outletType: outlet.outletType,
      },
      inScope,
      /** Plain words why this outlet is not in scope (null when it is) — shown instead of the capture button. */
      notInScopeReason,
      /** Visibility never applies to this outlet (type / programme not covered) — the sales app hides the card. */
      // (A campaign stream always applies — its campaign chose the outlet; only its temporary states can refuse it.)
      notApplicable: !inScope && !(campaignsOn && stream) && visibilityNotApplicable(outlet, config),
      canCapture: levelAllowed && inScope,
      // Campaigns on ONLY: the stream shown (null = standing), its campaign card (null = standing), and every live
      // campaign of the outlet this month (each is a stream of its own: `?campaignId=<id>`). Off → no keys.
      ...(campaignsOn ? { campaignId: stream, campaign, campaigns: liveCampaigns } : {}),
      windows: windowKeys.map((key) => {
        const { startDay, endDay } = windowBoundsForKey(key, freq);
        const cap = byWindow.get(key) ?? null;
        const closed = isWindowClosed(key, now, freq);
        return {
          windowKey: key,
          startDay,
          endDay,
          closed,
          captureId: cap?.id ?? null,
          status: cap?.status ?? null,
          currentVersion: cap?.currentVersion ?? null,
          rejectionReason: cap?.rejectionReason ?? null,
          // Sales-safe: status / reason / date only (the reviewer's user id is admin-only).
          photoReviews: salesPhotoReviews(cap?.photoReviews ?? null),
          // Why it was sent back, resolved once (words, else the code's label; flagged photos + their reasons).
          ...captureRejectionDisplay(cap, cap ? rejectionSchemas.get(cap.id) : null),
          ...(cap && rejectionPhotos.has(cap.id) ? { rejectionPhotos: rejectionPhotos.get(cap.id)! } : {}),
          state: this.deriveState(cap?.status ?? null, closed),
          ...(photosByWindow && cap ? { photos: photosByWindow.get(key) ?? null } : {}),
        };
      }),
    };
  }

  // ── Visibility Guide: the rep's guide (per-photo lines, D2a) (display only — D1/D2) ─────────

  /**
   * GET sales/outlets/:outletId/guide — what the rep is expected to photograph at this outlet in the CURRENT IST month.
   * Gated like the capture path (enabled + PHOTO_APPROVAL → 403 otherwise) and like the outlet card (a sales user + the
   * outlet in the caller's team → 403 "This outlet is not within your team."; unknown / removed → 404).
   * `{ guide: null }` when the client has no ENABLED guide (the app shows nothing); otherwise the resolver output for the
   * outlet's LIVE state / programme / sub-programme and the photos the active form asks of this outlet (visible +
   * required, in form order). Never blocks capture and never feeds approval.
   */
  async getOutletGuide(
    user: JwtPayload,
    outletId: string,
    /** Campaigns-on tenants: the capture STREAM the guide is for (absent = standing → the tenant form's photos). */
    campaignIdRaw?: string | null,
  ): Promise<{ guide: GuideResolution | null }> {
    const stream = this.streamOf(campaignIdRaw);
    await this.assertEnabled(user.clientId);
    await this.assertPhotoMode(user.clientId);
    const caller = await this.requireCallerSalesUser(user);
    const reach = await this.reachOutletIds(user.clientId, caller.id);
    if (!reach.has(outletId)) {
      throw new ForbiddenException('This outlet is not within your team.');
    }
    const outlet = await this.prisma.outlet.findFirst({
      where: { id: outletId, clientId: user.clientId, deletedAt: null },
      select: { id: true, state: true, programName: true, programCategory: true },
    });
    if (!outlet) throw new NotFoundException('Outlet not found.');

    // D-F3: a failed guide read is CONTAINED — a clean 503 the sheet already shows as "Couldn't load the guide · Retry"
    // (never a raw 500, never a silent "no guide"); logged as an error. Access errors above are untouched.
    try {
      // Cheap cached check first, so a client without an enabled guide (Deoleo) never reads the form for this.
      if (!(await this.guide.isGuideEnabled(user.clientId))) return { guide: null };
      const schema = await this.guideFormSchema(user.clientId, outletId, stream);
      const fields = guidePhotoFields(schema, outletContextValues(outlet), {});
      // Cached per client (60 s, busted on guide writes); null if the guide was switched off in between.
      const guide = await this.guide.resolveForOutlet(
        user.clientId,
        { state: outlet.state, programName: outlet.programName, programCategory: outlet.programCategory },
        istMonthKey(new Date()),
        fields,
      );
      return { guide };
    } catch (err) {
      this.guideLogger.error(
        `Visibility guide read failed for client ${user.clientId}, outlet ${outletId}: ${(err as Error)?.message ?? err}`,
      );
      throw new ServiceUnavailableException(GUIDE_UNAVAILABLE_MESSAGE);
    }
  }

  /**
   * The form whose photos the guide lists for this outlet: the tenant form (exactly today's read — the STANDING stream)
   * — or, campaigns on with a campaign stream asked for, that campaign's published form (the form the rep will fill)
   * while the outlet is a live member this month. A non-member / unpublished campaign falls back to the tenant form
   * here: the guide is display-only, and the capture sheet + submit refuse those cases explicitly.
   */
  private async guideFormSchema(clientId: string, outletId: string, stream: string | null): Promise<VisibilityFormSchema | null> {
    const config = await this.getConfig(clientId);
    if (stream && isCampaignsOn(config)) {
      const m = await this.streamMembership(this.prisma, clientId, outletId, stream, this.currentStreamMonth(config));
      if (m) {
        const f = await resolveCampaignFormVersion(this.prisma as unknown as Prisma.TransactionClient, clientId, stream);
        if (f) return f.formSchema as unknown as VisibilityFormSchema;
      }
    }
    const form = await this.prisma.visibilityForm.findUnique({
      where: { clientId },
      select: { formSchema: true },
    });
    return (form?.formSchema ?? null) as unknown as VisibilityFormSchema | null;
  }

  // ── Sales photo view (tenant-scoped: visibilityConfig.salesPhotoViewLevels) ──────────

  /** The caller's level is listed in the tenant's salesPhotoViewLevels (absent / empty = OFF). */
  private canViewPhotos(config: VisibilityConfigSettings, levelCode: string): boolean {
    return (config.salesPhotoViewLevels ?? []).includes(levelCode);
  }

  /**
   * The RE-CAPTURE right (owner 2026-12-10, every client): the caller could resubmit this capture right now. Mirrors
   * resubmitCapture's gate (a sales caller is required by both callers; "Visibility on" is asserted by
   * getSalesCapturePhotos — which hands out the photo URLs — but NOT re-checked per image by assertSalesMediaAccess,
   * the same as the existing view-level media path): the capture is sent back
   * (REJECTED / CHANGES_REQUESTED), in the CURRENT window, the caller's level may capture, the tenant is in
   * photo-approval mode, the outlet is in the caller's team AND still in visibility scope (loadInScopeOutlet's rule —
   * a deactivated / not-interested / parked / out-of-scope-type outlet cannot be re-captured, so it grants nothing).
   * Returns false instead of throwing. Cheap checks first; reach + scope are loaded lazily, only when everything else holds.
   */
  private async mayRecapture(
    config: VisibilityConfigSettings,
    caller: { levelCode: string },
    capture: { status: string | null; windowKey: string; outletId: string; campaignId?: string | null },
    loaders: { reach: () => Promise<Set<string>>; inScope: (outletId: string, campaignId: string | null) => Promise<boolean> },
  ): Promise<boolean> {
    if (capture.status !== 'REJECTED' && capture.status !== 'CHANGES_REQUESTED') return false;
    if (!config.allowedSalesLevels.includes(caller.levelCode)) return false;
    if (capture.windowKey !== currentWindowKey(new Date(), this.freqOf(config))) return false;
    if (!(await loaders.reach()).has(capture.outletId)) return false;
    // The capture's OWN stream decides the scope (campaignId is only read on campaigns tenants).
    return loaders.inScope(capture.outletId, this.streamOf(capture.campaignId));
  }

  /**
   * photo-approval mode AND the outlet in visibility scope for the capture's stream — the non-row half of the re-capture
   * right (uncached). Switch off → exactly the scope check of before.
   */
  private async recaptureOutletOk(
    clientId: string,
    outletId: string,
    config: VisibilityConfigSettings,
    stream: string | null = null,
  ): Promise<boolean> {
    if ((await this.tenant.resolveVisibilityCaptureMode(clientId)) !== 'PHOTO_APPROVAL') return false;
    if (isCampaignsOn(config)) return this.isOutletInStreamScope(clientId, outletId, config, stream);
    return this.isOutletInScope(clientId, outletId, liveCaptureScopeConfig(config));
  }

  /** recaptureOutletOk cached per (tenant, outlet, stream) for REACH_TTL_MS — used ONLY by the media-stream check. */
  private async cachedRecaptureOutletOk(
    clientId: string,
    outletId: string,
    config: VisibilityConfigSettings,
    stream: string | null = null,
  ): Promise<boolean> {
    const k = stream ? `${clientId}:${outletId}:${stream}` : `${clientId}:${outletId}`;
    const hit = this.recaptureOutletCache.get(k);
    if (hit && hit.exp > Date.now()) return hit.value;
    const value = await this.recaptureOutletOk(clientId, outletId, config, stream);
    boundedSet(this.recaptureOutletCache, k, { value, exp: Date.now() + REACH_TTL_MS });
    return value;
  }

  /** A memoised loader — the first call runs `load`, later calls reuse its promise. */
  private lazy<T>(load: () => Promise<T>): () => Promise<T> {
    let p: Promise<T> | undefined;
    return () => (p ??= load());
  }

  /** The current calendar month's window keys (IST, the tenant's frequency) — the only windows a sales viewer sees. */
  private currentMonthWindowKeys(config: VisibilityConfigSettings): string[] {
    const freq = this.freqOf(config);
    return windowsForMonth(currentWindowKey(new Date(), freq).slice(0, 7), freq);
  }

  /**
   * One capture's CURRENT photos for a sales viewer (the Visibility screen's "View photos") and for the rep re-capturing
   * a sent-back capture (the re-capture sheet's approved / "Your last photo" thumbnails — every client). Visibility on,
   * then:
   *   • tenants WITHOUT salesPhotoViewLevels: ONLY the re-capture right (mayRecapture — the full resubmit gate) opens
   *     it; an unknown capture id gets the SAME 403 as a denied one (no existence probe).
   *   • photo-view tenants: the capture exists in this tenant (else 404), its window is in the current month (else 403),
   *     and the caller is its submitter (A3), OR may re-capture it now, OR has a listed salesPhotoViewLevels level
   *     (else 403) with the outlet in the caller's team (else 403).
   * Cheap checks (status / level / window) run before the team reach and the outlet-scope read.
   */
  async getSalesCapturePhotos(user: JwtPayload, captureId: string): Promise<SalesCapturePhotos> {
    const { capture, config } = await this.assertSalesCaptureView(user, captureId);
    // (A re-capture grant is always the CURRENT window, so every path above is current-month only.)
    const photos = await this.salesPhotosFor(user.clientId, capture.outletId, config, [
      capture as unknown as SalesPhotoCaptureWithForm,
    ]);
    return photos.get(capture.windowKey)!;
  }

  /**
   * GET sales/captures/:captureId/history (owner 2026-12-22) — every photo each field of this capture has held this
   * window (oldest → newest) with its decision + reason; the reviewer is given only as the role word. The SAME access
   * rules as the capture's current photos (assertSalesCaptureView — submitter, re-capture right, or listed level + team;
   * tenant-scoped; current month only). Fixed reads: the capture, its submissions, its review events, its forms.
   */
  async getSalesCaptureHistory(user: JwtPayload, captureId: string): Promise<SalesCaptureHistory> {
    const { capture } = await this.assertSalesCaptureView(user, captureId);
    const [subs, events] = await Promise.all([
      this.prisma.visibilityCaptureSubmission.findMany({
        where: { clientId: user.clientId, captureId: capture.id },
        select: {
          version: true,
          formVersion: true,
          formValues: true,
          photoReviews: true,
          createdAt: true,
          submittedBy: { select: { user: { select: { name: true } } } },
          // Legacy fallback for a version older than the events / per-version snapshots.
          status: true,
          rejectionReason: true,
          rejectionReasonCode: true,
        },
      }),
      this.prisma.visibilityReviewEvent.findMany({
        where: { clientId: user.clientId, captureId: capture.id },
        // No actor columns: a sales viewer is never told which Gifsy user reviewed (role word only).
        select: { id: true, version: true, action: true, fieldId: true, reasonCode: true, reason: true, createdAt: true },
      }),
    ]);
    const subRows = subs ?? [];
    // The capture's own form first (display order), then any older version's form (a field since removed keeps its label).
    // Campaigns on: every version of a campaign capture was taken on that campaign's form (the key is absent otherwise).
    const campaignId = (capture as { campaignId?: string | null }).campaignId;
    const campaignKey = typeof campaignId === 'string' && campaignId ? { campaignId } : {};
    const forms = await this.schemasForCaptures(user.clientId, [
      { id: capture.id, formVersion: (capture as { formVersion?: number | null }).formVersion ?? null, ...campaignKey },
      ...subRows.map((s, i) => ({ id: `__sub${i}`, formVersion: s.formVersion, ...campaignKey })),
    ]);
    const photos = buildPhotoAttemptHistory(
      capture,
      cameraFieldsOf([...forms.values()]),
      subRows,
      (events ?? []).map((e) => ({ ...e, actorUserId: null, actorName: null })),
      { audience: 'sales' },
    );
    return {
      captureId: capture.id,
      windowKey: capture.windowKey,
      currentVersion: capture.currentVersion,
      status: capture.status,
      photos,
    };
  }

  /**
   * The access rule for ONE capture's photos (current or earlier attempts) for a sales viewer — see getSalesCapturePhotos.
   * Returns the capture (SALES_PHOTO_CAPTURE_SELECT) + the tenant config, or throws 403 / 404.
   */
  private async assertSalesCaptureView(user: JwtPayload, captureId: string) {
    await this.assertEnabled(user.clientId);
    const config = await this.getConfig(user.clientId);
    const caller = await this.requireCallerSalesUser(user);
    const viewOn = (config.salesPhotoViewLevels ?? []).length > 0;
    const capture = await this.prisma.visibilityCapture.findFirst({
      where: { id: captureId, clientId: user.clientId },
      // Campaigns on: + the capture's campaign (its form labels the photos). Off → exactly the select of before.
      // Display: keyed on the LASTING marker (owner 2027-01-02 — a campaign capture keeps its form labels after a switch-off).
      select: hasCampaignScopeConfig(config) ? { ...SALES_PHOTO_CAPTURE_SELECT, campaignId: true } : SALES_PHOTO_CAPTURE_SELECT,
    });
    const roleDenied = () => new ForbiddenException('Your role cannot view visibility photos.');
    const reach = this.lazy(() => this.reachOutletIds(user.clientId, caller.id));
    const loaders = {
      reach,
      inScope: (outletId: string, stream: string | null) =>
        stream ? this.recaptureOutletOk(user.clientId, outletId, config, stream) : this.recaptureOutletOk(user.clientId, outletId, config),
    };
    if (!viewOn) {
      // Feature OFF: the re-capture right is the only way in; a missing capture is indistinguishable from a denied one.
      // The message is about the CAPTURE, not the role: the usual cause is a stale list (already approved, the window
      // rolled over, the outlet was parked) — the rep's role is fine. Same text for missing vs denied (no existence probe).
      if (!capture || !(await this.mayRecapture(config, caller, capture, loaders))) {
        throw new ForbiddenException(RECAPTURE_PHOTOS_UNAVAILABLE);
      }
    } else {
      if (!capture) throw new NotFoundException('Capture not found.');
      if (!this.currentMonthWindowKeys(config).includes(capture.windowKey)) {
        throw new ForbiddenException("Only this month's visibility photos can be viewed.");
      }
      // The capture's own submitter may always see its photos (A3). Everyone else needs EITHER the re-capture right
      // (owner 2026-12-10: the rep re-shooting a sent-back capture sees the approved + flagged photos) OR a listed
      // level + team reach.
      if (capture.submittedBySalesUserId !== caller.id) {
        if (!(await this.mayRecapture(config, caller, capture, loaders))) {
          if (!this.canViewPhotos(config, caller.levelCode)) throw roleDenied();
          if (!(await reach()).has(capture.outletId)) {
            throw new ForbiddenException('This outlet is not within your team.');
          }
        }
      }
    }
    return { capture, config };
  }

  /**
   * Build the per-window photo lists for captures of ONE outlet: the form snapshot each capture was taken against
   * (batched — one read for all versions) and, only when a fence-required photo exists, the outlet's fence policy
   * (the SAME resolution the review queue badges use). No N+1: a fixed number of reads per call.
   */
  private async salesPhotosFor(
    clientId: string,
    outletId: string,
    config: VisibilityConfigSettings,
    captures: SalesPhotoCaptureWithForm[],
    /** Already-read forms keyed by capture id (must cover every capture) — skips the form read. */
    knownSchemas?: Map<string, VisibilityFormSchema | null>,
    /** Already-read versions of these captures (readCaptureSubmissions) — skips the version read. */
    knownSubs?: CaptureSubmissionRow[],
  ): Promise<Map<string, SalesCapturePhotos>> {
    const out = new Map<string, SalesCapturePhotos>();
    if (captures.length === 0) return out;
    const schemas = knownSchemas ?? (await this.schemasForCaptures(clientId, captures));
    const needFence = [...schemas.values()].some((s) => schemaHasFencePhoto(s));
    const fencePolicy = needFence ? await this.photoFencePolicy(clientId, outletId, config) : null;
    // Every stored version of these captures (indexed by captureId; a handful each) — dates / attributes a photo carried
    // forward from an earlier version to that version, not to the current one.
    const subs = knownSubs ?? (await this.readCaptureSubmissions(clientId, captures.map((c) => c.id)));
    const now = new Date();
    const freq = this.freqOf(config);
    for (const c of captures) {
      out.set(
        c.windowKey,
        buildSalesCapturePhotos(c, schemas.get(c.id) ?? null, fencePolicy, {
          windowClosed: isWindowClosed(c.windowKey, now, freq),
          submissions: subs.filter((s) => s.captureId === c.id),
        }),
      );
    }
    return out;
  }

  /** Every stored version of these captures (one read, indexed by captureId) — the columns the sales photo reads use. */
  private async readCaptureSubmissions(clientId: string, captureIds: string[]): Promise<CaptureSubmissionRow[]> {
    return (
      (await this.prisma.visibilityCaptureSubmission.findMany({
        where: { clientId, captureId: { in: captureIds } },
        select: {
          captureId: true,
          version: true,
          formValues: true,
          createdAt: true,
          submittedBy: { select: { user: { select: { name: true } } } },
        },
      })) ?? []
    );
  }

  /**
   * Photo beside the reason (owner 2026-12-22): per sent-back capture (already filtered to ones the caller may view),
   * the rejected photo(s) + each field's earlier-attempt count (buildRejectionPhotos). Two batched reads at most (the
   * captures' current answers + their stored versions); none when nothing is sent back. Captures with no photo to show
   * get no entry.
   */
  private async rejectionPhotosFor(
    clientId: string,
    captures: Array<{
      id: string;
      status: string | null;
      photoReviews: Prisma.JsonValue | null;
      rejectionReason: string | null;
      rejectionReasonCode?: string | null;
      formValues?: Prisma.JsonValue | null;
    }>,
    schemas: Map<string, VisibilityFormSchema | null>,
    /** Already-read versions covering these captures — skips the version read. */
    knownSubs?: Array<{ captureId: string; formValues: Prisma.JsonValue | null }>,
  ): Promise<Map<string, RejectionPhoto[]>> {
    const out = new Map<string, RejectionPhoto[]>();
    if (captures.length === 0) return out;
    const ids = captures.map((c) => c.id);
    const needValues = captures.some((c) => c.formValues === undefined);
    const [rows, subs] = await Promise.all([
      needValues
        ? this.prisma.visibilityCapture.findMany({ where: { clientId, id: { in: ids } }, select: { id: true, formValues: true } })
        : Promise.resolve([] as Array<{ id: string; formValues: Prisma.JsonValue | null }>),
      knownSubs
        ? Promise.resolve(knownSubs)
        : this.prisma.visibilityCaptureSubmission.findMany({
            where: { clientId, captureId: { in: ids } },
            select: { captureId: true, formValues: true },
          }),
    ]);
    const valuesById = new Map((rows ?? []).map((r) => [r.id, r.formValues]));
    const subsById = new Map<string, Array<{ formValues: Prisma.JsonValue | null }>>();
    for (const s of subs ?? []) {
      const list = subsById.get(s.captureId) ?? [];
      list.push(s);
      subsById.set(s.captureId, list);
    }
    for (const c of captures) {
      const photos = buildRejectionPhotos(
        { ...c, formValues: c.formValues !== undefined ? c.formValues : valuesById.get(c.id) ?? null },
        schemas.get(c.id) ?? null,
        subsById.get(c.id) ?? [],
      );
      if (photos.length > 0) out.set(c.id, photos);
    }
    return out;
  }

  /**
   * Partial re-capture: per CHANGES_REQUESTED capture, the CURRENT-form fields it has no answer for
   * (recaptureMissingFields — the same rule persistCapture's merge accepts answers for). Only captures with ≥1 such
   * field get an entry. Two reads at most (the few sent-back captures' values + the current form); none when no capture
   * is sent back. `captureSchemas` = each capture's own form (schemasForCaptures).
   */
  private async recaptureMissingFor(
    clientId: string,
    captures: Array<{ id: string; outletId: string; photoReviews: Prisma.JsonValue | null; campaignId?: string | null }>,
    captureSchemas: Map<string, VisibilityFormSchema | null>,
    ctxOf: (c: { outletId: string }) => Record<string, unknown>,
  ): Promise<Map<string, RecaptureMissingFields>> {
    const out = new Map<string, RecaptureMissingFields>();
    if (captures.length === 0) return out;
    // Campaigns on: a campaign capture is re-taken on its CAMPAIGN's current published form (what persistCapture
    // validates against). The key is only present on campaigns tenants — otherwise exactly the reads of before.
    const campaignIds = [
      ...new Set(captures.map((c) => c.campaignId).filter((v): v is string => typeof v === 'string' && v.length > 0)),
    ];
    const tenantCaps = captures.filter((c) => !(typeof c.campaignId === 'string' && c.campaignId));
    const [form, rows] = await Promise.all([
      tenantCaps.length > 0
        ? this.prisma.visibilityForm.findUnique({ where: { clientId }, select: { formSchema: true } })
        : Promise.resolve(null),
      this.prisma.visibilityCapture.findMany({
        where: { clientId, id: { in: captures.map((c) => c.id) } },
        select: { id: true, formValues: true },
      }),
    ]);
    const tenantSchema = (form?.formSchema ?? null) as unknown as VisibilityFormSchema | null;
    const campaignSchemas = new Map<string, VisibilityFormSchema | null>();
    for (const id of campaignIds) {
      const f = await resolveCampaignFormVersion(this.prisma as unknown as Prisma.TransactionClient, clientId, id);
      campaignSchemas.set(id, f ? (f.formSchema as unknown as VisibilityFormSchema) : null);
    }
    const valuesById = new Map((rows ?? []).map((r) => [r.id, r.formValues]));
    for (const c of captures) {
      const schema =
        typeof c.campaignId === 'string' && c.campaignId ? campaignSchemas.get(c.campaignId) ?? null : tenantSchema;
      if (!schema) continue;
      const fv = valuesById.get(c.id);
      const prior = fv && typeof fv === 'object' && !Array.isArray(fv) ? (fv as Record<string, unknown>) : {};
      const res = recaptureMissingFields(
        schema,
        prior,
        readPhotoReviews(c.photoReviews),
        captureSchemas.get(c.id) ?? null,
        ctxOf(c),
      );
      if (res.fields.length > 0) out.set(c.id, res);
    }
    return out;
  }

  /**
   * The form each capture was taken against, keyed by capture id: its stored version snapshot (ONE batched read for all
   * versions), else the tenant's current form (read at most once). No N+1. [] → empty map, no reads.
   */
  private async schemasForCaptures(
    clientId: string,
    captures: Array<{ id: string; formVersion: number | null | undefined; campaignId?: string | null }>,
  ): Promise<Map<string, VisibilityFormSchema | null>> {
    const schemas = new Map<string, VisibilityFormSchema | null>();
    if (captures.length === 0) return schemas;
    // Campaigns on: a campaign capture's formVersion is a version of ITS CAMPAIGN's form (VisibilityCampaignFormVersion).
    // `campaignId` is only ever read on campaigns tenants — otherwise every capture takes the tenant path below.
    const campaignCaps = captures.filter(isCampaignCaptureRef);
    if (campaignCaps.length > 0) {
      const byKey = await loadCampaignFormSchemas(
        this.prisma,
        clientId,
        campaignCaps.map((c) => ({ campaignId: c.campaignId as string, version: c.formVersion as number })),
      );
      // A campaign capture always stores a published campaign version; one not found has no form to show (null).
      for (const c of campaignCaps) {
        const snap = typeof c.formVersion === 'number' ? byKey.get(campaignFormKey(c.campaignId as string, c.formVersion)) : undefined;
        schemas.set(c.id, (snap ?? null) as unknown as VisibilityFormSchema | null);
      }
      captures = captures.filter((c) => !isCampaignCaptureRef(c));
      if (captures.length === 0) return schemas;
    }
    const versions = [
      ...new Set(captures.map((c) => c.formVersion).filter((v): v is number => typeof v === 'number')),
    ];
    const snaps = versions.length
      ? await this.prisma.visibilityFormVersion.findMany({
          where: { clientId, version: { in: versions } },
          select: { version: true, formSchema: true },
        })
      : [];
    const byVersion = new Map<number, VisibilityFormSchema>(
      (snaps ?? []).map((s) => [s.version, s.formSchema as unknown as VisibilityFormSchema]),
    );
    let currentForm: VisibilityFormSchema | null | undefined;
    for (const c of captures) {
      const snap = typeof c.formVersion === 'number' ? byVersion.get(c.formVersion) : undefined;
      if (snap) {
        schemas.set(c.id, snap);
        continue;
      }
      if (currentForm === undefined) {
        const f = await this.prisma.visibilityForm.findUnique({ where: { clientId }, select: { formSchema: true } });
        currentForm = f ? (f.formSchema as unknown as VisibilityFormSchema) : null;
      }
      schemas.set(c.id, currentForm);
    }
    return schemas;
  }

  /**
   * The per-photo fence policy for an outlet — mirrors VisibilityReviewService.photoFencePolicy: outlet-master tenants
   * (features.outletMasterGeo) use the outlet's coordinates + forced 200 m + accuracy buffer; every other tenant the
   * owner-partner's latest APPROVED KYC board-photo geo + the configured radius.
   */
  private async photoFencePolicy(
    clientId: string,
    outletId: string,
    config: VisibilityConfigSettings,
  ): Promise<PhotoFencePolicy> {
    const features = await this.resolveGeoFeatures(clientId);
    const outlet = await this.prisma.outlet.findFirst({
      where: { id: outletId, clientId },
      select: { latitude: true, longitude: true, partnerId: true },
    });
    if (features.outletMasterGeo === true) return outletMasterFencePolicy(outlet ?? {});
    return {
      reference: await this.outletReferenceGeo(clientId, outlet?.partnerId ?? null),
      radiusMeters: config.geoFence.radiusMeters,
      accuracyBuffer: false,
    };
  }

  /**
   * The tenant's photo field ids (CAMERA, current form + every stored version) and the active form's sample-image keys,
   * cached per tenant for PHOTO_FIELDS_TTL_MS so an image request does not re-read every form version.
   */
  private async photoFieldInfo(
    clientId: string,
    campaignsOn = false,
  ): Promise<{ fieldIds: string[]; sampleKeys: Set<string> }> {
    const hit = this.photoFieldCache.get(clientId);
    if (hit && hit.exp > Date.now()) return hit.value;
    const form = await this.prisma.visibilityForm.findUnique({ where: { clientId }, select: { formSchema: true } });
    const formSchema = (form?.formSchema ?? null) as unknown as VisibilityFormSchema | null;
    const versions =
      (await this.prisma.visibilityFormVersion.findMany({ where: { clientId }, select: { formSchema: true } })) ?? [];
    // Campaigns on: every campaign form version's photo fields + sample images, and every campaign's reference images
    // (the rep's capture sheet / campaign card shows them). Off → no extra reads.
    const campaignVersions = campaignsOn
      ? ((await this.prisma.visibilityCampaignFormVersion.findMany({ where: { clientId }, select: { formSchema: true } })) ?? [])
      : [];
    const campaignRefs = campaignsOn
      ? ((await this.prisma.visibilityCampaign.findMany({ where: { clientId }, select: { sampleImageKeys: true } })) ?? [])
      : [];
    const ids = new Set<string>();
    for (const s of [
      formSchema,
      ...versions.map((v) => v.formSchema as unknown as VisibilityFormSchema),
      ...campaignVersions.map((v) => v.formSchema as unknown as VisibilityFormSchema),
    ]) {
      for (const f of s?.fields ?? []) if (f.type === 'CAMERA') ids.add(f.id);
    }
    const sampleKeys = new Set(
      (formSchema?.fields ?? []).map((f) => f.sampleImageKey).filter((k): k is string => typeof k === 'string' && !!k),
    );
    for (const v of campaignVersions) {
      for (const f of (v.formSchema as unknown as VisibilityFormSchema | null)?.fields ?? []) {
        if (typeof f.sampleImageKey === 'string' && f.sampleImageKey) sampleKeys.add(f.sampleImageKey);
      }
    }
    for (const c of campaignRefs) {
      for (const k of Array.isArray(c.sampleImageKeys) ? c.sampleImageKeys : []) {
        if (typeof k === 'string' && k) sampleKeys.add(k);
      }
    }
    const value = { fieldIds: [...ids], sampleKeys };
    boundedSet(this.photoFieldCache, clientId, { value, exp: Date.now() + PHOTO_FIELDS_TTL_MS });
    return value;
  }

  /** A sales caller on a sales-photo-view tenant (the media stream may then send a short private cache header). */
  async salesMediaCacheable(user: JwtPayload): Promise<boolean> {
    if (!SALES_ROLES.has(user.role)) return false;
    return ((await this.getConfig(user.clientId)).salesPhotoViewLevels ?? []).length > 0;
  }

  /** reachOutletIds cached per (tenant, sales user) for REACH_TTL_MS — used ONLY by the media-stream check. */
  private async cachedReach(clientId: string, salesUserId: string): Promise<Set<string>> {
    const k = `${clientId}:${salesUserId}`;
    const hit = this.reachCache.get(k);
    if (hit && hit.exp > Date.now()) return hit.value;
    const value = await this.reachOutletIds(clientId, salesUserId);
    boundedSet(this.reachCache, k, { value, exp: Date.now() + REACH_TTL_MS });
    return value;
  }

  private readonly photoFieldCache = new Map<string, { value: { fieldIds: string[]; sampleKeys: Set<string> }; exp: number }>();
  private readonly reachCache = new Map<string, { value: Set<string>; exp: number }>();
  /** (tenant, outlet) → photo-approval mode AND outlet in visibility scope — the media check's re-capture half. */
  private readonly recaptureOutletCache = new Map<string, { value: boolean; exp: number }>();

  /**
   * Media-stream tightening for SALES callers (GET /visibility/captures/media) — FAIL-CLOSED, and applied ONLY when the
   * tenant has salesPhotoViewLevels set (absent / empty → returns immediately: today's behaviour). Admin roles are never
   * affected. With the feature ON, a sales caller may read a key of their own tenant only when it is:
   *   • a sample image of the tenant's active capture form (the capture form shows it), OR
   *   • the caller's OWN upload of this month — `visibility-media/<cid>/u/<caller>/<YYYY-MM>/…` (the capture form's
   *     pre-submit read-back; the form shows the local photo first anyway), OR
   *   • a photo of the CURRENT version of a CURRENT-MONTH capture that the caller submitted, or whose outlet is in the
   *     caller's team while the caller's level is listed, OR which the caller may re-capture right now (mayRecapture —
   *     the full resubmit gate: sent back, current window, capture level, photo-approval mode, in team, outlet still in
   *     visibility scope; owner 2026-12-10 — reach and the mode+scope result are cached for REACH_TTL_MS).
   *   • an OLDER version's photo (a previous attempt, owner 2026-12-22) of a current-month capture that passes the same
   *     rule as the bullet above (capturesHoldingOlderKey — read only when the key is not on any current version).
   * Everything else → 403: another team's photo (current or older), an older month, a level not listed, an
   * old-format upload (ownership cannot be proven), a `/vendor-import/` key. A key outside the caller's tenant folder
   * is left to viewMedia's existing check (unchanged). Cost per image: the cached settings / field ids / reach, one
   * capture lookup on the (clientId, windowKey) index, and one sales-user read.
   */
  async assertSalesMediaAccess(user: JwtPayload, key: string, captureHint?: string): Promise<void> {
    if (!SALES_ROLES.has(user.role)) return;
    if (typeof key !== 'string' || !key.startsWith(`${MEDIA_FOLDER_PREFIX}${user.clientId}/`)) return;
    const config = await this.getConfig(user.clientId);
    const viewLevels = config.salesPhotoViewLevels ?? [];
    if (viewLevels.length === 0) return; // feature OFF for this tenant → unchanged
    const deny = () => new ForbiddenException(NO_PHOTO_ACCESS);
    if (key.includes('..')) throw deny();
    // Visibility Guide reference images (`visibility-media/<own client>/guide/…`) are shown to every rep of the tenant
    // (capture card + per-photo "Expected" line) — never a capture photo, so no team / month check applies.
    if (isGuideMediaKey(key, user.clientId)) return;

    // Display (photo viewing): the LASTING marker — a campaign capture's photos stay viewable after a switch-off.
    const { fieldIds, sampleKeys } = hasCampaignScopeConfig(config)
      ? await this.photoFieldInfo(user.clientId, true)
      : await this.photoFieldInfo(user.clientId);
    if (sampleKeys.has(key)) return;

    // The caller's own upload of this month. The key is stamped with the UTC month; the UTC-month form is accepted ONLY
    // while the UTC and IST months differ — i.e. 00:00–05:30 IST on the 1st (N2). Otherwise the IST month only.
    const ownMonth = ownUploadMonth(key, user.clientId, uploaderSegment(user.sub));
    if (ownMonth) {
      const now = new Date();
      const istMonth = currentWindowKey(now, 1).slice(0, 7);
      const utcMonth = now.toISOString().slice(0, 7);
      if (ownMonth === istMonth) return;
      if (utcMonth !== istMonth && ownMonth === utcMonth) return;
      throw deny();
    }

    if (fieldIds.length === 0) throw deny();
    const monthKeys = this.currentMonthWindowKeys(config);
    // Campaigns on: + the capture's stream (a key of EITHER stream's capture is found; the re-capture right is judged
    // on that capture's own stream). Off → exactly the select of before.
    const rowSelect = (
      hasCampaignScopeConfig(config)
        ? { outletId: true, formValues: true, submittedBySalesUserId: true, status: true, windowKey: true, campaignId: true }
        : { outletId: true, formValues: true, submittedBySalesUserId: true, status: true, windowKey: true }
    ) as { outletId: true; formValues: true; submittedBySalesUserId: true; status: true; windowKey: true };
    // A2: the sales viewer sends the capture id (`c`) with each photo URL → one primary-key read, then verify the key is
    // really on that capture's current version. A missing / wrong hint falls back to the current-month scan.
    let current: Array<{
      outletId: string;
      formValues: Prisma.JsonValue | null;
      submittedBySalesUserId: string | null;
      status?: string | null;
      windowKey?: string;
      campaignId?: string | null;
    }> = [];
    const hint = typeof captureHint === 'string' && captureHint ? captureHint : undefined;
    if (hint) {
      const row = await this.prisma.visibilityCapture.findFirst({
        where: { id: hint, clientId: user.clientId, windowKey: { in: monthKeys } },
        select: rowSelect,
      });
      if (row && formValuesHoldKey(row.formValues, fieldIds, key)) current = [row];
      // Previous attempt of the hinted capture: its own versions (by captureId) BEFORE any month-wide scan — an older
      // key is never on a current version, so the scan below could not find it anyway.
      else if (row) current = await this.capturesHoldingOlderKey(user.clientId, monthKeys, fieldIds, key, hint, rowSelect);
    }
    if (current.length === 0) {
      current = (
        (await this.prisma.visibilityCapture.findMany({
          where: { clientId: user.clientId, windowKey: { in: monthKeys }, OR: mediaKeyRefWhere(fieldIds, key) },
          select: rowSelect,
        })) ?? []
      ).filter((c) => formValuesHoldKey(c.formValues, fieldIds, key));
    }
    if (current.length === 0) {
      // Previous attempts (owner 2026-12-22): an OLDER version's photo of a CURRENT-MONTH capture. The key must sit in a
      // stored version (submission) of that capture; the access decision below is then made on the capture itself —
      // exactly the rule for its current photos (submitter / re-capture right / listed level + team).
      current = await this.capturesHoldingOlderKey(user.clientId, monthKeys, fieldIds, key, undefined, rowSelect);
    }
    if (current.length === 0) throw deny();

    const caller = await this.requireCallerSalesUser(user);
    if (current.some((c) => c.submittedBySalesUserId === caller.id)) return; // A3: the capture's own submitter
    const reach = this.lazy(() => this.cachedReach(user.clientId, caller.id));
    const loaders = {
      reach,
      inScope: (outletId: string, stream: string | null) =>
        stream
          ? this.cachedRecaptureOutletOk(user.clientId, outletId, config, stream)
          : this.cachedRecaptureOutletOk(user.clientId, outletId, config),
    };
    // The re-capture right (owner 2026-12-10): the rep who may re-shoot this sent-back capture sees its photos.
    for (const c of current) {
      const row = {
        status: c.status ?? null,
        windowKey: c.windowKey ?? '',
        outletId: c.outletId,
        ...(c.campaignId !== undefined ? { campaignId: c.campaignId } : {}),
      };
      if (await this.mayRecapture(config, caller, row, loaders)) return;
    }
    if (!viewLevels.includes(caller.levelCode)) throw deny();
    const team = await reach();
    if (!current.some((c) => team.has(c.outletId))) throw deny();
  }

  /**
   * The current-month captures (this tenant) one of whose stored versions holds `key` in a photo field — the media
   * check's "previous attempt" path. With the capture hint: that capture's versions only (indexed by captureId); else
   * the month's versions holding the key (indexed by clientId + windowKey, exact JSON match), then their captures.
   */
  private async capturesHoldingOlderKey<S extends Record<string, true>>(
    clientId: string,
    monthKeys: string[],
    fieldIds: string[],
    key: string,
    captureHint: string | undefined,
    rowSelect: S,
  ): Promise<Array<{ outletId: string; formValues: Prisma.JsonValue | null; submittedBySalesUserId: string | null; status?: string | null; windowKey?: string }>> {
    const hint = typeof captureHint === 'string' && captureHint ? captureHint : null;
    const subs =
      (await this.prisma.visibilityCaptureSubmission.findMany({
        where: hint
          ? { clientId, captureId: hint, windowKey: { in: monthKeys } }
          : { clientId, windowKey: { in: monthKeys }, OR: mediaKeyRefWhere(fieldIds, key) },
        select: { captureId: true, formValues: true },
      })) ?? [];
    const ids = [...new Set(subs.filter((s) => formValuesHoldKey(s.formValues, fieldIds, key)).map((s) => s.captureId))];
    if (ids.length === 0) return [];
    const rows =
      (await this.prisma.visibilityCapture.findMany({
        where: { id: { in: ids }, clientId, windowKey: { in: monthKeys } },
        select: rowSelect,
      })) ?? [];
    return rows as unknown as Array<{
      outletId: string;
      formValues: Prisma.JsonValue | null;
      submittedBySalesUserId: string | null;
      status?: string | null;
      windowKey?: string;
    }>;
  }

  /** Map a capture status + window-closed flag to a UI state (D7). */
  private deriveState(status: string | null, windowClosed: boolean): CaptureUiState {
    if (status === 'APPROVED') return 'approved';
    if (windowClosed) return 'late'; // closed with no approval → missed/late
    if (status === 'SUBMITTED') return 'awaiting';
    // CHANGES_REQUESTED is treated exactly like the old whole-capture REJECTED "re-open":
    // the rep must re-capture the rejected photo(s); the window is NOT satisfied.
    if (status === 'REJECTED' || status === 'CHANGES_REQUESTED') return 'rejected';
    return 'due';
  }

  // ── Sales: submit / resubmit (D10/D11) ───────────────────────────────────────

  /**
   * Submit a capture for one in-scope outlet in the CURRENT window. Fail-closed auth
   * (allowed level + downline reach), form validation, IST window-key, geo-fence
   * enforcement, dup-hash recording, and — in ONE transaction — first-approved-wins +
   * versioned upsert (v1 SUBMITTED, or a REJECTED row → version+1 SUBMITTED).
   */
  async submitCapture(user: JwtPayload, dto: SubmitCaptureDto) {
    await this.assertEnabled(user.clientId);
    await this.assertPhotoMode(user.clientId);
    const config = await this.getConfigFresh(user.clientId);
    // The capture STREAM (absent / null = standing). Switch off → a campaign stream is refused (400).
    const stream = this.streamOf(dto.campaignId);
    this.assertStreamAllowed(config, stream);
    const caller = await this.requireCallerSalesUser(user);

    // AUTH fail-closed (D8): allowed level AND the outlet in the caller's subtree.
    if (!config.allowedSalesLevels.includes(caller.levelCode)) {
      throw new ForbiddenException('Your sales level is not permitted to capture visibility.');
    }
    const reach = await this.reachOutletIds(user.clientId, caller.id);
    if (!reach.has(dto.outletId)) {
      throw new ForbiddenException('This outlet is not within your team.');
    }

    const outlet = await this.loadStreamOutlet(user.clientId, dto.outletId, config, stream);
    return this.persistCapture(user, config, caller, outlet, dto.formValues, null, { captureGeo: dto.captureGeo, clientNow: dto.clientNow }, stream);
  }

  /**
   * The outlet for a capture of ONE stream, or the refusal in plain words. Switch off → exactly loadInScopeOutlet of
   * before. Campaigns on: STANDING → the standing scope (withoutCampaignScope); an outlet that is only in via a campaign
   * has no standing stream (400 naming the campaign). CAMPAIGN → the outlet-level guards + a live membership of THAT
   * campaign for the current window's month (not a member → 400 "not in the campaign … this month").
   */
  private async loadStreamOutlet(
    clientId: string,
    outletId: string,
    config: VisibilityConfigSettings,
    stream: string | null,
  ) {
    if (!isCampaignsOn(config)) return this.loadInScopeOutlet(clientId, outletId, liveCaptureScopeConfig(config));
    const month = this.currentStreamMonth(config);
    if (!stream) {
      try {
        return await this.loadInScopeOutlet(clientId, outletId, withoutCampaignScope(config));
      } catch (e) {
        if (!(e instanceof BadRequestException)) throw e;
        // Not in the standing scope: a campaign-only outlet (guards fine, a live membership) is told where to capture.
        const ms = await this.liveMemberships(this.prisma, clientId, [outletId], month);
        if (ms.length > 0 && (await this.isOutletInStreamScope(clientId, outletId, config, ms[0].campaignId))) {
          throw new BadRequestException(campaignOnlyOutletMessage(ms[0].campaign.name));
        }
        throw e;
      }
    }
    const outlet = await this.prisma.outlet.findFirst({
      where: {
        AND: [
          { id: outletId },
          this.outletGuardsWhere(clientId, config),
          { visibilityCampaignOutlets: { some: { campaignId: stream, ...visibilityCampaignMembershipWhere(month) } } },
        ],
      },
      select: CAPTURE_OUTLET_SELECT,
    });
    if (outlet) return outlet;
    const raw = await this.prisma.outlet.findFirst({
      where: { id: outletId, clientId },
      select: outOfScopeReasonSelect(config, { month }),
    });
    if (!raw || raw.deletedAt) throw new NotFoundException('Outlet not found.');
    const campaign = await this.streamCampaign(clientId, stream);
    if (!(await this.streamMembership(this.prisma, clientId, outletId, stream, month))) {
      throw new BadRequestException(outletNotInCampaignMessage(campaign.name));
    }
    // A member that fails an outlet-level guard (removed / deactivated / Parked / KYC pending) → that guard's words.
    throw new BadRequestException(
      visibilityOutOfScopeReason({ ...raw, visibilityCampaignOutlets: [{}] }, config, { month }) ??
        'This outlet is not in the visibility scope.',
    );
  }

  /**
   * DISPLAY ONLY (owner 2026-11-28): the fence's distance for one phone fix at this outlet, so the rep sees
   * "Distance from outlet: 8.3 km" under a fence photo instead of the phone's ±accuracy (which reps read as the
   * distance). Writes nothing and decides nothing — submit re-runs the fence on the stored fix.
   *
   * The number is the one submit would use for the SAME fix: the same reference (outlet master coords under
   * features.outletMasterGeo, else the latest approved KYC board-photo geo), the same radius (forced 200 m under the
   * gate, else visibilityConfig.geoFence.radiusMeters), the same accuracy-buffer / 0,0 rules, and the same
   * fenceDistanceMeters helper as persistCapture's per-photo loop — all resolved by the SAME resolveFence call
   * persistCapture makes. Returned as WHOLE metres via fenceDisplayMeters (never cm precision; an outside fix rounds UP
   * so it reads > the radius). Fence not applicable (disabled, or no usable reference) → both null, and the FE shows
   * no distance line. Never returns the outlet's coordinates. Gated exactly like submit (enabled, PHOTO_APPROVAL,
   * allowed level, downline reach, in-scope outlet).
   */
  async getFenceDistance(
    user: JwtPayload,
    dto: { outletId: string; lat: number; lng: number; accuracy?: number },
  ): Promise<{ distanceMeters: number | null; radiusMeters: number | null }> {
    await this.assertEnabled(user.clientId);
    await this.assertPhotoMode(user.clientId);
    const config = await this.getConfig(user.clientId);
    const caller = await this.requireCallerSalesUser(user);
    if (!config.allowedSalesLevels.includes(caller.levelCode)) {
      throw new ForbiddenException('Your sales level is not permitted to capture visibility.');
    }
    const reach = await this.reachOutletIds(user.clientId, caller.id);
    if (!reach.has(dto.outletId)) {
      throw new ForbiddenException('This outlet is not within your team.');
    }
    const outlet = await this.loadInScopeOutlet(user.clientId, dto.outletId, liveCaptureScopeConfig(config));

    // The SAME resolution persistCapture uses (resolveFence) — no re-derived policy, so the two cannot drift.
    const geoFeatures = await this.resolveGeoFeatures(user.clientId);
    const fence = await this.resolveFence(user.clientId, outlet, config, geoFeatures.outletMasterGeo === true);
    if (!fence.enabled || !fence.reference) return { distanceMeters: null, radiusMeters: null };
    const geo: GpsCapture = { lat: dto.lat, lng: dto.lng };
    if (typeof dto.accuracy === 'number') geo.accuracy = dto.accuracy;
    // RAW distance (the number the verdict compares) → display rounding; never the 2-dp stored value.
    const raw = fenceRawDistanceMeters(geo, fence.policy);
    return {
      distanceMeters: raw == null ? null : fenceDisplayMeters(raw, fence.radiusMeters),
      radiusMeters: fence.radiusMeters,
    };
  }

  /**
   * THE fence resolution for one outlet — used by BOTH persistCapture (the verdict) and getFenceDistance (the rep's
   * preview), so the reference, radius, enabled flag and per-photo policy can never drift between them.
   *   • outletMasterGeo tenants (Bajaj): outlet-master coords (isUsableReference-guarded), forced ON at 200 m, accuracy
   *     buffer + 0,0-unverifiable ON;
   *   • every other tenant: the latest APPROVED KYC board-photo geo + visibilityConfig.geoFence (enabled / radius),
   *     no buffer — exactly what evaluateGeoFence derived on its own before.
   */
  private async resolveFence(
    clientId: string,
    outlet: { partnerId: string | null; latitude?: unknown; longitude?: unknown },
    config: VisibilityConfigSettings,
    outletMasterGeoEnabled: boolean,
  ): Promise<{
    enabled: boolean;
    radiusMeters: number;
    reference: { lat: number; lng: number } | null;
    policy: PhotoFencePolicy;
  }> {
    const reference = outletMasterGeoEnabled
      ? outletMasterReference(outlet)
      : await this.outletReferenceGeo(clientId, outlet.partnerId);
    const radiusMeters = outletMasterGeoEnabled ? OUTLET_MASTER_GEOFENCE_RADIUS_M : config.geoFence.radiusMeters;
    return {
      enabled: outletMasterGeoEnabled ? true : config.geoFence.enabled,
      radiusMeters,
      reference,
      policy: {
        reference,
        radiusMeters,
        accuracyBuffer: outletMasterGeoEnabled,
        nullIslandUnverifiable: outletMasterGeoEnabled,
      },
    };
  }

  /** Re-capture after a rejection (D11) — only a REJECTED capture, re-authorized. */
  async resubmitCapture(user: JwtPayload, captureId: string, dto: ResubmitCaptureDto) {
    await this.assertEnabled(user.clientId);
    await this.assertPhotoMode(user.clientId);
    const config = await this.getConfigFresh(user.clientId);
    const caller = await this.requireCallerSalesUser(user);

    const capture = await this.prisma.visibilityCapture.findFirst({
      where: { id: captureId, clientId: user.clientId },
    });
    if (!capture) throw new NotFoundException('Capture not found.');
    // Re-open statuses: the explicit whole-capture REJECTED, OR the per-photo
    // CHANGES_REQUESTED (some photos rejected → re-capture only those, merge the rest).
    if (capture.status !== 'REJECTED' && capture.status !== 'CHANGES_REQUESTED') {
      throw new BadRequestException(
        'Only a rejected or changes-requested capture can be resubmitted.',
      );
    }

    // M1 — a resubmit is valid ONLY within the SAME window the rejected capture belongs to.
    // If the window has rolled over, persistCapture would recompute windowKey=now and write
    // a NEW windowKey into the submission while updating the OLD capture row — retro-satisfying
    // a closed window. Block it: the current window needs a fresh capture.
    const currentKey = currentWindowKey(new Date(), this.freqOf(config));
    if (capture.windowKey !== currentKey) {
      throw new ConflictException(
        'This window has closed; the current window needs a fresh capture (start a new capture).',
      );
    }

    // Re-authorize (level + reach) before accepting a new version.
    if (!config.allowedSalesLevels.includes(caller.levelCode)) {
      throw new ForbiddenException('Your sales level is not permitted to capture visibility.');
    }
    const reach = await this.reachOutletIds(user.clientId, caller.id);
    if (!reach.has(capture.outletId)) {
      throw new ForbiddenException('This outlet is not within your team.');
    }

    // The stream is the CAPTURE's own (a re-take never changes stream). A campaign capture with the switch now off → 400.
    const stream = this.streamOf((capture as { campaignId?: string | null }).campaignId);
    this.assertStreamAllowed(config, stream);
    const outlet = await this.loadStreamOutlet(user.clientId, capture.outletId, config, stream);
    return this.persistCapture(user, config, caller, outlet, dto.formValues, capture, { captureGeo: dto.captureGeo, clientNow: dto.clientNow }, stream);
  }

  /** True when the outlet is in visibility scope by THE single rule (visibilityUniverseWhere), decided in the DB. */
  private async isOutletInScope(clientId: string, outletId: string, config: VisibilityConfigSettings): Promise<boolean> {
    if (!config.outletScope.length) return false;
    const row = await this.prisma.outlet.findFirst({
      where: { AND: [{ id: outletId }, visibilityUniverseWhere(clientId, config)] },
      select: { id: true },
    });
    return !!row;
  }

  /**
   * Load an outlet that is IN visibility scope — THE single rule (visibilityUniverseWhere: not deleted /
   * deactivated, KYC-approved `isActive`, not Not-interested / Parked, type ∈ outletScope, programs) — the same
   * predicate as the rep's capture list and the report's denominator, so a rep can never create a capture the
   * report would not count (M2: coverage can never exceed the in-scope universe). Out of scope → 400 with the plain
   * reason (visibilityOutOfScopeReason); an unknown / removed outlet → 404.
   */
  private async loadInScopeOutlet(
    clientId: string,
    outletId: string,
    config: VisibilityConfigSettings,
  ) {
    const outlet = await this.prisma.outlet.findFirst({
      // An empty outletScope is `in: []` → matches nothing (D12: empty = none).
      where: { AND: [{ id: outletId }, visibilityUniverseWhere(clientId, config)] },
      select: CAPTURE_OUTLET_SELECT,
    });
    if (outlet) return outlet;
    // Not in scope (or unknown): explain it in plain words — evaluated LIVE on the outlet's current attributes (D9).
    const raw = await this.prisma.outlet.findFirst({
      where: { id: outletId, clientId },
      // Switch off → exactly OUT_OF_SCOPE_REASON_SELECT; campaigns on → + this month's live membership (so the reason
      // can say "not in a live visibility campaign for <month>").
      select: outOfScopeReasonSelect(config),
    });
    if (!raw || raw.deletedAt) throw new NotFoundException('Outlet not found.');
    throw new BadRequestException(
      visibilityOutOfScopeReason(raw, config) ?? 'This outlet is not in the visibility scope.',
    );
  }

  /**
   * Shared validate → window-key → geo-fence → dup-hash → transaction (create v1 or
   * version+1 over a REJECTED row). `existing` is null for a fresh submit; a REJECTED
   * row for a resubmit.
   */
  private async persistCapture(
    user: JwtPayload,
    config: VisibilityConfigSettings,
    caller: CallerSalesUser,
    outlet: {
      id: string;
      outletCode: string;
      name: string;
      partnerId: string | null;
      // Outlet-master coords (Prisma Decimal | null) — the geo-fence reference under outletMasterGeo.
      latitude?: Prisma.Decimal | null;
      longitude?: Prisma.Decimal | null;
      programCategory?: string | null;
      // Programme — the `__program__` outlet-context clause source.
      programName?: string | null;
    },
    submittedRaw: Record<string, unknown> | undefined,
    existing: {
      id: string;
      status: string;
      currentVersion: number;
      formValues?: Prisma.JsonValue | null;
      photoReviews?: Prisma.JsonValue | null;
      /** The form version the capture was taken against — tells a field ADDED since from one left blank. */
      formVersion?: number | null;
      /** The row as read before the transaction — the resubmit's lost-update guard compares against it. */
      updatedAt?: Date | null;
      /** Campaigns on: the campaign the capture was taken under (a re-take keeps it). */
      campaignId?: string | null;
    } | null,
    /** Location gate: the phone's submit-time fix + clock (requireLocation tenants only; see visibility-location.helper). */
    gateInput: { captureGeo?: unknown; clientNow?: unknown } = {},
    /** The capture STREAM (campaign id; null = standing). Always null on a tenant without the switch. */
    stream: string | null = null,
  ) {
    // ── VISIBILITY CAMPAIGNS (visibilityConfig.campaigns === true ONLY) ──────────────────────────────────────────
    // TWO STREAMS (owner 2027-01-01): the caller names the stream. CAMPAIGN stream → stamped with that campaign and
    // validated against + recording the campaign's published form (the outlet's live membership of it was checked by
    // loadStreamOutlet and is re-checked inside the transaction). STANDING stream → the tenant form, no campaignId.
    // One capture per (outlet, window, stream). Switch off → nothing here runs: the tenant form, no campaignId key
    // anywhere (byte-identical writes).
    const campaignsOn = isCampaignsOn(config);
    const stampCampaignId: string | null = campaignsOn ? stream : null;
    let form: { formSchema: Prisma.JsonValue; version: number } | null = null;
    if (stampCampaignId) {
      const cf = await this.campaignPublishedForm(this.prisma, user.clientId, stampCampaignId);
      form = { formSchema: cf.formSchema as unknown as Prisma.JsonValue, version: cf.version };
    }
    // The capture-row where of THIS stream (campaign-config tenants: + campaignId; Bajaj: nothing — the 3-key lookup).
    const streamWhere = this.captureStreamWhere(config, stampCampaignId);
    if (!stampCampaignId) {
      form = await this.prisma.visibilityForm.findUnique({
        where: { clientId: user.clientId },
      });
    }
    if (!form) {
      throw new BadRequestException('No visibility form is configured for this tenant.');
    }
    const schema = form.formSchema as unknown as VisibilityFormSchema;
    const formVersion = form.version;

    // Design B (sub-program-driven conditional photos): merge the SERVER-AUTHORITATIVE
    // outlet context into the values map used to evaluate visibleWhen / requiredWhen, so a
    // clause can key on the outlet's Sub-Program. ANTI-SPOOF: strip any reserved `__…__`
    // keys the client sent (a crafted payload must not be able to drop a required photo)
    // and inject the server-derived ctx LAST. The ctx keys are NOT form fields, so
    // validateSubmittedValues projects them out — they are never persisted in formValues.
    const ctx = outletContextValues(outlet);
    const cleaned = stripReservedKeys(submittedRaw ?? {});

    const now = new Date();
    const freq = this.freqOf(config);
    const windowKey = windowKeyForDate(now, freq);

    // ── PARTIAL RE-CAPTURE MERGE (VISIBILITY-PER-PHOTO-APPROVAL) ─────────────────────
    // When the prior (outlet, window) capture is CHANGES_REQUESTED, carry the APPROVED
    // photos forward UNTOUCHED and accept new media ONLY for the non-approved CAMERA fields.
    // The prior row is the passed resubmit row, else the existing row for this window (so a
    // rep cannot bypass the merge by calling plain submit instead of resubmit).
    // Campaigns: the prior row of THE SAME STREAM (a standing re-take never merges a campaign capture, or vice versa).
    const priorRow =
      existing ??
      (await this.prisma.visibilityCapture.findFirst({
        where: { clientId: user.clientId, outletId: outlet.id, windowKey, ...streamWhere },
        select: {
          id: true,
          status: true,
          formValues: true,
          photoReviews: true,
          currentVersion: true,
          formVersion: true,
          // Campaigns on: the prior version's form is a CAMPAIGN form version. Never selected when off.
          ...(campaignsOn ? { campaignId: true } : {}),
        },
      }));

    const isMerge = !!priorRow && priorRow.status === 'CHANGES_REQUESTED';
    const priorValues: Record<string, unknown> =
      isMerge && priorRow!.formValues && typeof priorRow!.formValues === 'object' && !Array.isArray(priorRow!.formValues)
        ? (priorRow!.formValues as Record<string, unknown>)
        : {};
    const carriedReviews: PhotoReviews = {};
    let effectiveRaw: Record<string, unknown> = cleaned;
    // What THIS request actually contributed to the stored values (a merge ignores every other key) — the location
    // gate and the stored representative fix judge only these. A fresh / whole-capture re-capture: the whole payload.
    let acceptedRequest: Record<string, unknown> = cleaned;
    // Re-take only (set in the merge): what the phone showed as editable + whether the form moved on since the capture.
    let offeredFieldIds = new Set<string>();
    let formChangedSinceCapture = false;
    // The schema validation runs on — the form itself, except APPROVED carried photos are exempt from per-photo rules.
    let validationSchema: VisibilityFormSchema = schema;

    if (isMerge) {
      const priorReviews = readPhotoReviews(priorRow!.photoReviews);
      // Fields the earlier capture has NO answer for (e.g. a required field the admin added after it was taken) — THE
      // same rule the rep's list uses to show them (recaptureMissingFields), so the phone and the merge never drift.
      const captureSchema =
        typeof priorRow!.formVersion === 'number' && priorRow!.formVersion !== formVersion
          ? (
              await this.schemasForCaptures(user.clientId, [
                {
                  id: priorRow!.id,
                  formVersion: priorRow!.formVersion,
                  // Campaigns on only (the key is never read otherwise): the prior version's campaign form.
                  ...(campaignsOn ? { campaignId: (priorRow as { campaignId?: string | null }).campaignId ?? null } : {}),
                },
              ])
            ).get(priorRow!.id) ?? null
          : schema;
      // Evaluated with the SAME outlet context validation uses below, so "listed" and "validated" agree.
      const missing = new Map(
        recaptureMissingFields(schema, priorValues, priorReviews, captureSchema, ctx).fields.map((f) => [
          f.fieldId,
          f.reason,
        ]),
      );
      const has = (k: string) => Object.prototype.hasOwnProperty.call(cleaned, k);
      // Start from the full prior snapshot (keeps non-photo answers stable) and overlay ONLY:
      //   (a) the rep's new media for the non-approved photos, and
      //   (b) answers for the listed fields (missing) — an earlier answer that no longer fits the form is replaced, or
      //       cleared when the rep leaves it empty (the phone showed it empty with "no longer fits" — validation then
      //       decides whether it may stay empty).
      // A payload can never overwrite an earlier answer or an approved photo — and a non-photo answer that can't be
      // accepted is REFUSED in plain words (never silently dropped): the form changed since the phone loaded it.
      // What the phone was shown as editable this re-take: the flagged photos + the listed fields. A validation error on
      // anything else (or any error once the form version moved on) means the phone's form is stale → reopen hint.
      offeredFieldIds = new Set<string>([
        ...Object.entries(priorReviews).filter(([, r]) => r?.status === 'REJECTED').map(([id]) => id),
        ...missing.keys(),
      ]);
      formChangedSinceCapture = typeof priorRow!.formVersion === 'number' && priorRow!.formVersion !== formVersion;
      const merged: Record<string, unknown> = { ...priorValues };
      acceptedRequest = {};
      // NOTE (unreachable full-form case): the phone always shows the PARTIAL form for a CHANGES_REQUESTED capture —
      // that status is only ever derived from ≥1 REJECTED photo review (deriveCaptureStatus) and the sales list always
      // returns photoReviews, so the sheet's partial check holds. A phone therefore never sends earlier answers here; a
      // changed one means a stale / crafted payload and is refused below rather than silently dropped.
      for (const f of schema.fields ?? []) {
        if (f.type !== 'CAMERA' && !missing.has(f.id) && has(f.id)) {
          const same = JSON.stringify(cleaned[f.id] ?? null) === JSON.stringify(priorValues[f.id] ?? null);
          if (!same) {
            throw new BadRequestException(
              `"${f.label}" can’t be changed on this re-take — the form was changed. Close and reopen this outlet to see the latest fields.`,
            );
          }
        }
        if (f.type === 'CAMERA') {
          const pr = priorReviews[f.id];
          if (pr && pr.status === 'APPROVED') {
            // ANTI-TAMPER: the STORED approved photo is authoritative — a resubmit payload can
            // never replace it. Keep the stored media value + carry its APPROVED review untouched.
            merged[f.id] = priorValues[f.id];
            carriedReviews[f.id] = pr;
          } else if (has(f.id)) {
            // Rejected/pending photo (or a photo field added since) → accept the rep's new media; review cleared (pending).
            merged[f.id] = cleaned[f.id];
            acceptedRequest[f.id] = cleaned[f.id];
          }
        } else if (missing.has(f.id) && has(f.id)) {
          // (b) no earlier answer → the rep's answer now.
          merged[f.id] = cleaned[f.id];
          acceptedRequest[f.id] = cleaned[f.id];
        }
      }
      // An earlier answer that no longer fits (INVALID) must be answered on the phone — the phone sends the key even when
      // the rep leaves it empty (null). Not sent at all = an old phone build that never showed it → refuse (never drop it
      // silently), unless the field is hidden for this capture anyway (validation would drop it).
      for (const f of schema.fields ?? []) {
        if (missing.get(f.id) !== 'INVALID' || has(f.id)) continue;
        if (evaluateVisibleWhen(f, { ...merged, ...ctx })) {
          throw new BadRequestException(
            `"${f.label}" needs a new answer — the form was changed. Close and reopen this outlet to see the latest fields.`,
          );
        }
        delete merged[f.id];
      }
      effectiveRaw = merged;
      // APPROVED photos are authoritative: they were accepted under the form they were taken on, so a photo rule
      // tightened since (e.g. gpsMaxAccuracy) never re-judges them. Media-ownership checks below still apply.
      const approvedIds = new Set(Object.keys(carriedReviews));
      if (approvedIds.size > 0) {
        validationSchema = {
          ...schema,
          fields: (schema.fields ?? []).map((f) =>
            approvedIds.has(f.id) && f.type === 'CAMERA' ? { ...f, gpsMaxAccuracy: undefined } : f,
          ),
        };
      }
    }

    const { errors, errorFieldIds, values } = validateSubmittedValues(validationSchema, { ...effectiveRaw, ...ctx });
    if (errors.length > 0) {
      // Re-take only: when an error is about a field the phone did NOT show as editable (or the form changed since the
      // capture), the phone's form is stale — tell the rep what to do. Otherwise (incl. every fresh capture, Deoleo
      // included) the message is unchanged.
      const stale =
        isMerge && (formChangedSinceCapture || errorFieldIds.some((id) => !offeredFieldIds.has(id)));
      throw new BadRequestException(
        `Form validation failed: ${errors.join(' | ')}${stale ? ` ${RECAPTURE_REOPEN_HINT}` : ''}`,
      );
    }

    // Defensive anti-tamper re-assert: an APPROVED photo always resolves to the STORED value,
    // regardless of what the resubmit payload contained (the merge already forced this).
    if (isMerge) {
      for (const fieldId of Object.keys(carriedReviews)) {
        if (Object.prototype.hasOwnProperty.call(priorValues, fieldId)) {
          values[fieldId] = priorValues[fieldId];
        }
      }
    }

    // L1 — every submitted CAMERA key must live under THIS caller's tenant media folder;
    // a rep cannot point a capture at an arbitrary/cross-tenant object.
    this.assertMediaKeysOwned(user.clientId, schema, values);
    // N1 (photo-view tenants only): a rep may not "borrow" a known photo key into their own capture (and then read it as
    // its submitter). Every photo must be their OWN upload, or exactly the photo that field held on this capture's
    // previous version (the carry-forward). Tenants without salesPhotoViewLevels: unchanged.
    if ((config.salesPhotoViewLevels ?? []).length > 0) {
      const priorFv =
        priorRow?.formValues && typeof priorRow.formValues === 'object' && !Array.isArray(priorRow.formValues)
          ? (priorRow.formValues as Record<string, unknown>)
          : {};
      this.assertPhotosTakenThisVisit(user, schema, values, priorFv);
    }

    // The photoReviews to persist on the re-opened capture: carried-forward APPROVED photos
    // on a partial re-capture; nothing (null) on a fresh submit / whole-capture re-capture.
    const resubmitReviews: Prisma.InputJsonValue | typeof Prisma.JsonNull =
      Object.keys(carriedReviews).length > 0
        ? (carriedReviews as unknown as Prisma.InputJsonValue)
        : Prisma.JsonNull;

    // ── OUTLET-MASTER GEO-FENCE GATE (Bajaj-only via clients.features.outletMasterGeo) ──────
    // When ON: the fence REFERENCE becomes the OUTLET-MASTER lat/long (not the KYC board photo),
    // the fence is FORCE-ENABLED at OUTLET_MASTER_GEOFENCE_RADIUS_M (ignoring visibilityConfig.
    // geoFence.enabled/radiusMeters), and an OUTSIDE capture is blocked with the owner's exact
    // message. Missing outlet-master coords OR no photo GPS fix → 'unverifiable' (allow + flag),
    // never a hard-block. When OFF → EXACTLY today's behavior (KYC board-photo ref + the tenant's
    // visibilityConfig.geoFence), byte-identical for Deoleo / every non-gated tenant.
    const geoFeatures = await this.resolveGeoFeatures(user.clientId);
    const outletMasterGeoEnabled = geoFeatures.outletMasterGeo === true;

    // ── LOCATION GATE ("no location, no use" — features.requireLocation, sales reps only; LOCATION-GATE.md) ──
    // DEFAULT ON for every tenant (owner 2026-11-21); explicit `false` (console emergency off) → nothing here runs.
    // ON → every location-tagged photo the rep submits
    // NOW must carry a valid fix (carried-forward approved photos are not re-checked), else 400 before any write.
    const locationRequired = isLocationRequiredFor(geoFeatures, user.role);
    if (locationRequired) {
      if (isPhoneClockWrong(gateInput.clientNow)) throw new BadRequestException(PHONE_CLOCK_WRONG_MESSAGE);
      const refusal = visibilityLocationRefusal(schema, values, new Set(Object.keys(carriedReviews)), acceptedRequest, gateInput.captureGeo, {
        clientNow: gateInput.clientNow,
        evalValues: { ...effectiveRaw, ...ctx }, // the exact map validation evaluated
      });
      if (refusal) throw new BadRequestException(refusal);
    }
    const recordOutside = (distanceM: number | null, accuracyM: number | null) =>
      locationRequired
        ? recordFenceBlock(this.prisma, {
            actorId: user.sub,
            clientId: user.clientId,
            flow: 'VISIBILITY',
            outletId: outlet.id,
            distanceM,
            accuracyM,
          })
        : Promise.resolve();
    // isUsableReference (not just a null-check) guards the OUTLET-MASTER coords: a 0/0 sentinel
    // or out-of-range master value → treated as NO reference → 'unverifiable' (allow+flag) in
    // both fence paths below, never a spurious block of a rep at the real outlet.
    // Shared with the review badges (geo-fence.helper outletMasterReference) so the two never drift.
    // ONE resolution (resolveFence) shared with the rep's distance preview (getFenceDistance), so the two never drift.
    const fence = await this.resolveFence(user.clientId, outlet, config, outletMasterGeoEnabled);
    // Effective fence params: forced on at the shared 200 m under the gate; the tenant's config otherwise.
    const fenceEnabled = fence.enabled;
    const fenceRadius = fence.radiusMeters;
    // Block message (EVERY tenant, owner 2026-11-28) — outsideFenceMessage carries the fence's own distance + radius
    // (reps read the phone's ±accuracy as the distance; the message now states the real one, e.g. "You are 8.3 km…").

    // Geo-fence — TWO paths, chosen by the form schema. A form with ≥1 CAMERA field
    // flagged `geoFenceRequired` uses the NEW per-photo path (each such photo's embedded
    // shutter-time geo is fenced); otherwise fall through to the LEGACY single-GPS_POINT
    // path, byte-identical to before. Both fold into the same typed columns
    // (geoFenceOk / distanceMeters / captureLat|Lng|Accuracy / capturedAt).
    const fenceFields = (schema.fields ?? []).filter(
      (f) => f.type === 'CAMERA' && f.geoFenceRequired === true,
    );
    // Which fence photos are EVALUATED. Outlet-master fence tenants (Bajaj): only the fence photos that APPLY to this
    // outlet — visible under its visibleWhen (incl. the outlet's Sub-Program) and required or actually captured. A
    // hidden conditional slot (Privilege-only Window 2 at an Elite outlet) or an optional empty slot is no longer read
    // as an "unverifiable" photo (prod bug 2026-11-19). A required-but-empty slot never gets here — validation already
    // refused it. Every other tenant (Deoleo): all fence fields, exactly as before. The PATH choice (per-photo vs legacy)
    // still follows the schema, so a capture whose applicable list is empty stays on the per-photo path (unverifiable).
    const evaluatedFenceFields = outletMasterGeoEnabled
      ? applicableCameraFields(schema, { ...effectiveRaw, ...ctx }, (f) => f.geoFenceRequired === true, values)
      : fenceFields;

    const flags: string[] = [];
    let distanceMeters: number | null;
    let geoFenceOk: boolean | null;
    // `repGeo` = the representative photo used for the map-pin columns (the FIRST
    // fence-required photo that had a fix; legacy path → the single GPS_POINT fix).
    let repGeo: CaptureGeo;
    // The fence reference, kept for the location-gate STORED location below (switch-on tenants only).
    let storeReference: { lat: number; lng: number } | null = null;
    // The RAW distance the fence DECISION used (the farthest judged fenced fix) — what the rep's success screen shows.
    // Distinct from the stored informational `distanceMeters`, which the location gate may re-point at another fix.
    let decisionRaw: number | null = null;

    if (fenceFields.length > 0) {
      // ── NEW PER-PHOTO PATH ──────────────────────────────────────────────────────
      // Reference geo, resolved ONCE: the OUTLET-MASTER lat/long under the outletMasterGeo gate,
      // else the legacy latest-APPROVED KYC board-photo geo. Radius likewise is the forced 200 m
      // under the gate, else the tenant's configured radius.
      const reference = fence.reference;
      const radius = fenceRadius;
      storeReference = reference;

      let anyInside = false;
      let anyOutside = false;
      let anyUnverifiable = false;
      let worstDistance: number | null = null; // max distance among fence photos with a fix
      let worstGeo: GpsCapture | null = null; // representative pin = the worst (farthest) fixed photo
      let worstLabel: string | null = null; // the farthest photo's label (named in the block message)
      let worstRaw: number | null = null; // the farthest photo's RAW distance — the number the verdict compared
      let outsideCount = 0;

      if (evaluatedFenceFields.length === 0) anyUnverifiable = true; // nothing applicable with a photo = "no fix", as today
      // ONE policy for every photo — the SAME resolution the reviewer's per-photo badges use
      // (geo-fence.helper classifyPhotoFence). ACCURACY BUFFER (outlet-master tenants only): a fix whose OWN reported
      // accuracy is worse than the fence radius cannot place the photo in/out → 'unverifiable' (allow + flag), never a
      // block. Non-gated tenants: no buffer (byte-identical). Resolved by resolveFence (shared with getFenceDistance).
      const policy: PhotoFencePolicy = fence.policy;
      for (const f of evaluatedFenceFields) {
        const g = readMediaValue(values[f.id]).geo ?? null;
        const { status } = classifyPhotoFence(g, policy);
        // The photo's fence distance — the SAME helper the rep's "Distance from outlet" preview uses
        // (fenceDistanceMeters: null when unverifiable or the accuracy buffer applies; else haversine, 2 dp).
        const raw = fenceRawDistanceMeters(g, policy);
        if (raw != null && g) {
          const rounded = Math.round(raw * 100) / 100; // the stored (2 dp) informational distance — unchanged
          // Track the worst (farthest) fixed photo so the map pin (repGeo) and distanceMeters
          // always reference the SAME photo (audit fix — a pin/distance mismatch misled the reviewer).
          if (worstRaw === null || raw > worstRaw) {
            worstRaw = raw;
            worstDistance = rounded;
            worstGeo = g;
            worstLabel = f.label;
          }
        }
        if (status === 'inside') anyInside = true;
        else if (status === 'outside') {
          anyOutside = true;
          outsideCount += 1;
        } else {
          anyUnverifiable = true; // 'unverifiable'
        }
      }

      // Aggregate verdict (audit HIGH fix — "geoFenceOk === true" must mean GENUINELY verified
      // at the outlet, never "merely not caught outside"):
      //   • fence DISABLED            → null  (nothing was enforced; mirror the legacy path)
      //   • any photo OUTSIDE         → false (blocked below when enabled)
      //   • EVERY fence photo inside  → true  (a real pass — no unverifiable, no outside)
      //   • else (≥1 unverifiable, none outside) → null (surfaces UNVERIFIABLE to the approver;
      //     an absent fix per owner D1 flags-but-doesn't-block, but must NOT read as a clean pass).
      if (!fenceEnabled) {
        geoFenceOk = null;
      } else if (anyOutside) {
        geoFenceOk = false;
      } else if (anyUnverifiable || !anyInside) {
        geoFenceOk = null;
      } else {
        geoFenceOk = true;
      }
      distanceMeters = worstDistance;
      decisionRaw = worstRaw;
      repGeo = this.photoToCaptureGeo(worstGeo);

      if (fenceEnabled) {
        if (anyOutside) {
          await recordOutside(worstDistance, typeof worstGeo?.accuracy === 'number' ? worstGeo.accuracy : null);
          // Every tenant (owner 2026-11-28, platform-wide): the fence's own distance + radius, never ±accuracy, naming
          // the farthest photo (with any outside one the farthest fixed photo IS outside: its distance > the radius).
          throw new ForbiddenException(
            outsideFenceMessage(worstRaw, radius, { label: worstLabel, moreCount: outsideCount - 1 }),
          );
        }
        if (anyUnverifiable) flags.push('GEO_UNVERIFIABLE');
      }

      // Advisory flags (non-blocking) from the representative photo geo.
      if (repGeo.capturedAt) {
        const skew = Math.abs(now.getTime() - repGeo.capturedAt.getTime());
        if (skew > CLOCK_SKEW_FLAG_MS) flags.push('CLOCK_SKEW');
      }
      if (repGeo.accuracy != null && repGeo.accuracy > LOW_ACCURACY_FLAG_M) {
        flags.push('LOW_ACCURACY');
      }
    } else {
      // ── LEGACY SINGLE-GPS_POINT PATH ────────────────────────────────────────────
      // Byte-identical to before when outletMasterGeo is OFF. Under the gate, the reference +
      // enabled + radius are OVERRIDDEN to the outlet-master coords / forced 200 m (the override
      // is undefined otherwise, so evaluateGeoFence runs its original config-driven logic).
      const extracted = this.extractCaptureGeo(schema, values);
      // Outlet-master tenants: a 0,0 GPS value is the "no location" default, never a fix — unverifiable (allow + flag),
      // never "far from the outlet". Every other tenant: exactly as before.
      const geo =
        outletMasterGeoEnabled && extracted.lat === 0 && extracted.lng === 0
          ? { lat: null, lng: null, accuracy: null, capturedAt: null }
          : extracted;
      const res = await this.evaluateGeoFence(
        user.clientId,
        outlet.partnerId,
        config,
        geo,
        // The shared resolution (resolveFence) for EVERY tenant — identical to the former config-driven default for
        // non-gated tenants (KYC board reference + config.geoFence), so the verdict is unchanged.
        { reference: fence.reference, enabled: fenceEnabled, radiusMeters: fenceRadius },
      );
      // ACCURACY BUFFER (gated path only): a fix whose OWN reported accuracy is worse than the
      // fence radius cannot be trusted to place the capture in/out — treat as 'unverifiable'
      // (allow + flag via the geoFenceOk===null branch below), never a distance-based block.
      // Non-gated tenants never take this branch (byte-identical).
      const accuracyTooLow =
        outletMasterGeoEnabled &&
        geo.accuracy != null &&
        Number.isFinite(geo.accuracy) &&
        geo.accuracy > fenceRadius;
      distanceMeters = accuracyTooLow ? null : res.distanceMeters;
      decisionRaw = accuracyTooLow ? null : res.rawDistanceMeters;
      geoFenceOk = accuracyTooLow ? null : res.geoFenceOk;
      repGeo = geo;
      if (locationRequired) {
        storeReference = fence.reference;
      }

      const captureGeoPresent = geo.lat != null && geo.lng != null;
      if (fenceEnabled) {
        // H1 — FAIL-CLOSED when a reference geo EXISTS but the capture geo is
        // missing/unparseable/out-of-range: a rep must not be able to defeat the fence by
        // sending no/garbage GPS. (No reference geo → allow-but-flag GEO_UNVERIFIABLE below.)
        // SKIPPED under the outletMasterGeo gate — the owner's rule there is "no photo GPS →
        // UNVERIFIABLE (allow + flag), never block"; only an OUTSIDE fix is blocked.
        if (!outletMasterGeoEnabled && res.referencePresent && !captureGeoPresent) {
          throw new ForbiddenException(
            'A valid GPS location is required to capture at this outlet (geo-fence is enabled).',
          );
        }
        if (geoFenceOk === false) {
          await recordOutside(res.distanceMeters, geo.accuracy);
          // Every tenant (owner 2026-11-28, platform-wide): the fence's own distance + radius, never ±accuracy.
          // fenceRadius === config.geoFence.radiusMeters on non-gated tenants (forced 200 m under the gate).
          // Named after the fenced GPS field (the FIRST GPS_POINT — the one extractCaptureGeo reads).
          const gpsLabel = (schema.fields ?? []).find((f) => f.type === 'GPS_POINT')?.label ?? null;
          // The RAW distance the verdict compared (never the 2-dp stored one) → the shown number can't contradict it.
          throw new ForbiddenException(outsideFenceMessage(res.rawDistanceMeters, fenceRadius, { label: gpsLabel }));
        }
      }

      // Advisory flags (non-blocking): clock skew + low GPS accuracy.
      if (geo.capturedAt) {
        const skew = Math.abs(now.getTime() - geo.capturedAt.getTime());
        if (skew > CLOCK_SKEW_FLAG_MS) flags.push('CLOCK_SKEW');
      }
      if (geo.accuracy != null && geo.accuracy > LOW_ACCURACY_FLAG_M) flags.push('LOW_ACCURACY');
      if (geoFenceOk === null && fenceEnabled) flags.push('GEO_UNVERIFIABLE');
    }

    // ── LOCATION GATE (switch-on tenants only) — always STORE a representative real fix (audit #1) ──
    // The fence above only sets the map-pin columns when it could measure a distance (outlet coordinates on file, a
    // usable accuracy, or a GPS_POINT form). Without that, a capture whose photos DID carry a fix would be stored with
    // NULL captureLat/Lng and counted as "No GPS" by the Location report / digest. Fallback order: the first real
    // tagged-photo fix, else the phone's submit-time captureGeo, else a GPS field. Only the stored location columns
    // change — the fence verdict (geoFenceOk / distanceMeters) and the flags are untouched, so a poor-accuracy fix is
    // reported as poor accuracy. Switch-off tenants (Deoleo) store exactly what they stored before.
    // Round 4 #2: on switch-on tenants the STORED representative location is ALWAYS chosen fresh-first (new photos of
    // this request → captureGeo → GPS sent now → carried-forward), never the farthest of the MERGED values (which can be
    // an old carried photo). The fence VERDICT (geoFenceOk, blocking, flags) still uses every photo as before. The stored
    // distance is recomputed for that same stored fix (pin and distance always describe one fix; null without a
    // reference or when the fix's own accuracy is worse than the fence radius — the same buffer rule as the fence).
    if (locationRequired) {
      const chosen = this.firstRealFix(schema, values, gateInput.captureGeo, acceptedRequest, new Set(Object.keys(carriedReviews)));
      if (chosen) {
        repGeo = this.photoToCaptureGeo(chosen);
        const acc = typeof chosen.accuracy === 'number' && Number.isFinite(chosen.accuracy) ? chosen.accuracy : null;
        distanceMeters =
          storeReference && !(acc != null && acc > fenceRadius)
            ? Math.round(haversineMeters(chosen.lat, chosen.lng, storeReference.lat, storeReference.lng) * 100) / 100
            : null;
      }
    }

    // The rep's success-screen distance = the FENCE DECISION's own distance (never the location gate's re-pointed
    // stored one). Shown only when the fence applied and the judged distance is inside (an accepted capture can never
    // read "outside"); otherwise null → no distance line.
    const fenceApplied = fenceEnabled && !!fence.reference;
    const decisionDisplay =
      fenceApplied && decisionRaw != null && decisionRaw <= fenceRadius
        ? fenceDisplayMeters(decisionRaw, fenceRadius)
        : null;

    // Hash the capture photos BEFORE the transaction (network I/O outside the tx).
    const hashes = await this.hashCaptureMedia(user.clientId, schema, values);

    const jsonValues = values as Prisma.InputJsonValue;

    try {
      return await this.prisma.$transaction(async (tx) => {
        // FIRST-APPROVED-WINS (D7): an APPROVED capture already satisfies this window.
        const approved = await tx.visibilityCapture.findFirst({
          where: {
            clientId: user.clientId,
            outletId: outlet.id,
            windowKey,
            status: 'APPROVED',
            // Per STREAM: an approved standing capture never satisfies the campaign stream (or vice versa).
            ...streamWhere,
          },
          select: { id: true },
        });
        if (approved) {
          throw new ConflictException('This window is already satisfied by an approved capture.');
        }

        // Campaigns on: re-check the campaign stream INSIDE the transaction — the outlet's membership of THIS campaign
        // must still be live for the window's month (removed / campaign ended / archived since the form was loaded →
        // 409, reopen), never stamped stale. The standing stream does not depend on memberships.
        if (campaignsOn) {
          // S1 (audit 2027-01-01): hold the campaign tenant lock SHARED for the rest of this transaction — the SAME key
          // the campaign service takes EXCLUSIVELY for every membership write (remove outlets, date edits, End now…:
          // `pg_advisory_xact_lock(hashtext('viscamp:' || clientId))`). A remove-outlets running now waits for this
          // capture to commit (and then sees it → "ends after this month", never a soft remove under a fresh capture);
          // a remove that committed first is seen by the membership re-check below (→ refused). Captures do not block
          // each other (shared).
          await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext('viscamp:' || ${user.clientId}::text))`;
          if (
            stampCampaignId &&
            !(await this.streamMembership(tx, user.clientId, outlet.id, stampCampaignId, monthOfWindowKey(windowKey)))
          ) {
            throw new ConflictException(CAMPAIGN_CHANGED_MESSAGE);
          }
        }

        // Re-read the current row of THIS stream inside the tx (or the passed REJECTED row for resubmit).
        const current = existing
          ? await tx.visibilityCapture.findUnique({ where: { id: existing.id } })
          : await tx.visibilityCapture.findFirst({
              where: { clientId: user.clientId, outletId: outlet.id, windowKey, ...streamWhere },
            });

        let capture;
        let version: number;

        if (!current) {
          version = 1;
          capture = await tx.visibilityCapture.create({
            data: {
              clientId: user.clientId,
              outletId: outlet.id,
              outletCode: outlet.outletCode,
              outletName: outlet.name,
              windowKey,
              status: 'SUBMITTED',
              formValues: jsonValues,
              // Fresh v1 — no reviews yet.
              photoReviews: Prisma.JsonNull,
              currentVersion: 1,
              formVersion,
              captureLat: repGeo.lat,
              captureLng: repGeo.lng,
              captureAccuracy: repGeo.accuracy,
              distanceMeters,
              geoFenceOk,
              capturedAt: repGeo.capturedAt,
              receivedAt: now,
              submittedBySalesUserId: caller.id,
              // Campaigns on ONLY: the campaign this capture was taken under (no key at all when off).
              ...(stampCampaignId ? { campaignId: stampCampaignId } : {}),
            },
          });
        } else if (current.status === 'REJECTED' || current.status === 'CHANGES_REQUESTED') {
          // Campaigns on: a re-take stays in the capture's own stream — one stamped with ANOTHER stream than the form
          // just validated against is refused (never silently re-stamped).
          if (campaignsOn && (current.campaignId ?? null) !== stampCampaignId) {
            throw new ConflictException(CAMPAIGN_CHANGED_MESSAGE);
          }
          // Lost-update guard (same rule as the review side, persistReview): the carried-forward reviews were built
          // from the row as READ before this transaction (`existing`). Write only if it is still exactly that row
          // (status, version, updatedAt) — Postgres re-checks this WHERE under the row lock — so a per-photo review
          // that landed in between is never silently overwritten while its event stays in the history. The loser
          // gets a 409 and writes nothing (no submission, no event).
          const seen = existing ?? current;
          version = seen.currentVersion + 1;
          try {
            capture = await tx.visibilityCapture.update({
            where: {
              id: current.id,
              status: seen.status as VisibilityCaptureStatus,
              currentVersion: seen.currentVersion,
              ...(seen.updatedAt ? { updatedAt: seen.updatedAt } : {}),
            },
            data: {
              // Re-opened for re-review (always SUBMITTED): the rejected photo(s) are now
              // pending again; a whole-capture REJECTED re-capture carries no reviews.
              status: 'SUBMITTED',
              formValues: jsonValues,
              // Partial re-capture carries the APPROVED photos' reviews forward; a whole-capture
              // re-capture clears them (null).
              photoReviews: resubmitReviews,
              currentVersion: version,
              formVersion,
              captureLat: repGeo.lat,
              captureLng: repGeo.lng,
              captureAccuracy: repGeo.accuracy,
              distanceMeters,
              geoFenceOk,
              capturedAt: repGeo.capturedAt,
              receivedAt: now,
              submittedBySalesUserId: caller.id,
              // Re-open cleanly: clear the prior whole-capture rejection + review attribution.
              rejectionReason: null,
              rejectionReasonCode: null,
              approvedByUserId: null,
              reviewedAt: null,
              updatedAt: now,
              // Campaigns on ONLY: keep / set the capture's campaign (no key at all when off).
              ...(stampCampaignId ? { campaignId: stampCampaignId } : {}),
              // A re-take re-opens the capture for review: any hold is cleared — written ONLY when one was set, so a
              // capture that was never held gets exactly the update of before.
              ...(current.holdAt != null || current.holdByUserId != null || current.holdReason != null
                ? { holdAt: null, holdByUserId: null, holdReason: null }
                : {}),
            },
          });
          } catch (e) {
            if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2025') {
              throw new ConflictException(CAPTURE_JUST_REVIEWED_MESSAGE);
            }
            throw e;
          }
        } else {
          // SUBMITTED (awaiting review) — a fresh submit cannot silently overwrite it.
          throw new BadRequestException(
            'This outlet already has a capture awaiting review for the current window.',
          );
        }

        // A portal capture can move the tenant's go-live only if it had none yet (cache entry null) — drop that entry.
        if (version === 1) noteVisibilityPortalCapture(user.clientId);

        await tx.visibilityCaptureSubmission.create({
          data: {
            clientId: user.clientId,
            captureId: capture.id,
            outletId: outlet.id,
            windowKey,
            version,
            status: 'SUBMITTED',
            formValues: jsonValues,
            // Per-version snapshot of the reviews carried into this version (null for v1 /
            // whole-capture re-capture; carried APPROVED reviews on a partial re-capture).
            photoReviews: resubmitReviews,
            formVersion,
            captureLat: repGeo.lat,
            captureLng: repGeo.lng,
            captureAccuracy: repGeo.accuracy,
            distanceMeters,
            geoFenceOk,
            submittedBySalesUserId: caller.id,
            // Campaigns on ONLY: the version's campaign (no key at all when off).
            ...(stampCampaignId ? { campaignId: stampCampaignId } : {}),
          },
        });

        // Permanent review history (same transaction): who submitted which version, when.
        await appendReviewEvents(tx, [
          {
            clientId: user.clientId,
            captureId: capture.id,
            outletId: outlet.id,
            windowKey,
            version,
            action: version === 1 ? 'SUBMITTED' : 'RESUBMITTED',
            statusAfter: 'SUBMITTED',
            actorUserId: user.sub,
            actorName: user.name ?? null,
            createdAt: now,
          },
        ]);

        const { dupHashes } = await this.media.recordImageHashes(
          tx,
          user.clientId,
          capture.id,
          hashes,
        );

        return {
          // Switch off: the row WITHOUT the campaign / hold columns — the response is exactly what it was before
          // those columns existed (the create/update return the whole row).
          capture: this.stripCampaignColumns(capture, config),
          version,
          geoFenceOk,
          distanceMeters,
          // The radius the fence applied — null when it did not apply (fence off / no outlet reference). The rep's
          // success screen shows the distance only when this is set (the same rule as the capture-screen line).
          fenceRadiusMeters: fenceApplied ? fenceRadius : null,
          // The distance the fence DECISION used (whole metres, display-rounded from the raw value the verdict
          // compared) — what the rep's success screen shows. Accepted capture ⇒ every judged fix was inside, so this
          // is ≤ the radius; null when nothing was judged (no fix / unverifiable / fence not applied). `distanceMeters`
          // above keeps its stored informational meaning (the location gate may point it at another fix).
          fenceDecisionDistanceMeters: decisionDisplay,
          flags,
          duplicatePhoto: dupHashes.length > 0,
        };
      });
    } catch (e) {
      // The (clientId,outletId,windowKey) or (captureId,version) unique raced a concurrent
      // submit → clean 409 rather than a raw 500.
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw new ConflictException('A concurrent capture occurred for this window — please retry.');
      }
      throw e;
    }
  }

  // ── Geo helpers ─────────────────────────────────────────────────────────────

  /** Parse the capture geo from the schema's GPS_POINT field of the validated values. */
  private extractCaptureGeo(
    schema: VisibilityFormSchema,
    values: Record<string, unknown>,
  ): CaptureGeo {
    const gpsField = (schema.fields ?? []).find((f) => f.type === 'GPS_POINT');
    const empty: CaptureGeo = { lat: null, lng: null, accuracy: null, capturedAt: null };
    if (!gpsField) return empty;

    const raw = values[gpsField.id];
    // Range-validated lat/lng ONLY (lat −90..90, lng −180..180); garbage/out-of-range
    // yields null lat/lng so the geo-fence treats it as "no usable capture geo" (H1).
    const point = parseGpsPoint(raw);
    if (!point) return empty;

    // accuracy + capturedAt are advisory; pull them from the (already object-or-JSON) blob.
    let obj: Record<string, unknown> = {};
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      obj = raw as Record<string, unknown>;
    } else if (typeof raw === 'string') {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          obj = parsed as Record<string, unknown>;
        }
      } catch {
        obj = {};
      }
    }
    const accuracy = this.toNum(obj.accuracy);
    let capturedAt: Date | null = null;
    const at = obj.capturedAt ?? values['capturedAt'];
    if (typeof at === 'string' || typeof at === 'number') {
      const d = new Date(at);
      if (!isNaN(d.getTime())) capturedAt = d;
    }
    return { lat: point.lat, lng: point.lng, accuracy, capturedAt };
  }

  private toNum(v: unknown): number | null {
    const n = typeof v === 'number' ? v : typeof v === 'string' ? parseFloat(v) : NaN;
    return Number.isFinite(n) ? n : null;
  }

  /**
   * Project a per-photo `GpsCapture` (the embedded shutter-time fix) onto the internal
   * CaptureGeo shape used for the map-pin columns. `null` (no representative photo) →
   * all-null. Mirrors extractCaptureGeo's accuracy/capturedAt coercion.
   */
  /**
   * Location gate: the representative real fix to STORE — FRESH sources first (round-3 #8): new tagged photos of this
   * request, then the submit-time `captureGeo`, then GPS fields sent in this request; carried-forward photos / merged
   * GPS values only when nothing fresh exists (the gate rule normally guarantees a fresh one).
   */
  private firstRealFix(
    schema: VisibilityFormSchema,
    values: Record<string, unknown>,
    captureGeo: unknown,
    requestValues: Record<string, unknown> = {},
    carried: ReadonlySet<string> = new Set(),
  ): GpsCapture | null {
    const inRequest = (id: string) => Object.prototype.hasOwnProperty.call(requestValues, id) && !carried.has(id);
    const asCapture = (raw: unknown): GpsCapture | null => {
      const val = typeof raw === 'string' ? (() => { try { return JSON.parse(raw) as unknown; } catch { return null; } })() : raw;
      const p = parseGpsPoint(val);
      if (!p || !isRealFix(p)) return null;
      const o = (val ?? {}) as Record<string, unknown>;
      return {
        lat: p.lat,
        lng: p.lng,
        accuracy: typeof o.accuracy === 'number' && Number.isFinite(o.accuracy) ? o.accuracy : undefined,
        capturedAt: typeof o.capturedAt === 'string' ? o.capturedAt : undefined,
      };
    };
    const fields = schema.fields ?? [];
    const tagged = fields.filter((f) => f.type === 'CAMERA' && (f.geoFenceRequired === true || f.geotag === true));
    const gps = fields.filter((f) => f.type === 'GPS_POINT');
    const photoFix = (id: string) => {
      const g = readMediaValue(values[id]).geo;
      return g && isRealFix(g) ? g : null;
    };
    for (const f of tagged) if (inRequest(f.id)) { const g = photoFix(f.id); if (g) return g; }
    const submitFix = asCapture(captureGeo);
    if (submitFix) return submitFix;
    for (const f of gps) if (inRequest(f.id)) { const g = asCapture(values[f.id]); if (g) return g; }
    // Nothing fresh — fall back to carried-forward / merged-back values.
    for (const f of tagged) { const g = photoFix(f.id); if (g) return g; }
    for (const f of gps) { const g = asCapture(values[f.id]); if (g) return g; }
    return null;
  }

  private photoToCaptureGeo(g: GpsCapture | null): CaptureGeo {
    if (!g) return { lat: null, lng: null, accuracy: null, capturedAt: null };
    let capturedAt: Date | null = null;
    if (typeof g.capturedAt === 'string' || typeof g.capturedAt === 'number') {
      const d = new Date(g.capturedAt);
      if (!isNaN(d.getTime())) capturedAt = d;
    }
    return { lat: g.lat, lng: g.lng, accuracy: this.toNum(g.accuracy), capturedAt };
  }

  /**
   * Compare the capture geo to the outlet's reference geo (latest APPROVED
   * KycSubmission.boardPhotoLat/Lng of the owner partner). Returns:
   *   geoFenceOk = true  → within radius; false → outside (caller BLOCKS on false);
   *   null → reference geo unavailable OR no capture geo → ALLOW but FLAG (D10).
   */
  private async evaluateGeoFence(
    clientId: string,
    partnerId: string | null,
    config: VisibilityConfigSettings,
    geo: CaptureGeo,
    // Outlet-master geo-fence OVERRIDE (Bajaj-only). When present it supplies the reference geo +
    // forced enabled/radius, replacing the KYC-board reference and config.geoFence. Undefined →
    // the original config-driven logic (byte-identical for every non-gated tenant).
    override?: { reference: { lat: number; lng: number } | null; enabled: boolean; radiusMeters: number },
  ): Promise<{ distanceMeters: number | null; rawDistanceMeters: number | null; geoFenceOk: boolean | null; referencePresent: boolean }> {
    // referencePresent distinguishes the two null cases for the caller (H1):
    //   ref exists + no capture geo  → caller HARD-BLOCKS (non-gated path only);
    //   no ref                       → allow-but-flag GEO_UNVERIFIABLE.
    const ref = override ? override.reference : await this.outletReferenceGeo(clientId, partnerId);
    const referencePresent = !!ref;
    if (geo.lat == null || geo.lng == null || !ref) {
      return { distanceMeters: null, rawDistanceMeters: null, geoFenceOk: null, referencePresent };
    }
    const distance = haversineMeters(geo.lat, geo.lng, ref.lat, ref.lng);
    const rounded = Math.round(distance * 100) / 100;
    // geoFenceOk is only meaningful when the fence is enabled; when off we still record
    // the informational distance but leave the pass/fail null (no enforcement).
    const fenceEnabled = override ? override.enabled : config.geoFence.enabled;
    const fenceRadius = override ? override.radiusMeters : config.geoFence.radiusMeters;
    const geoFenceOk = fenceEnabled ? distance <= fenceRadius : null;
    // rawDistanceMeters = the exact number compared with the radius (rep-facing display derives from it).
    return { distanceMeters: rounded, rawDistanceMeters: distance, geoFenceOk, referencePresent };
  }

  /**
   * Outlet-master geo-fence gate (Bajaj-only). Reuses the SAME feature resolution
   * admin-outlets.service.ts uses — a direct Client.features read. OFF for every other tenant
   * (incl. live Deoleo), so the gated behavior never touches them.
   */
  private async resolveGeoFeatures(clientId: string): Promise<Record<string, unknown>> {
    const c = await this.prisma.client.findUnique({
      where: { id: clientId },
      select: { features: true },
    });
    return ((c?.features ?? {}) as Record<string, unknown>) ?? {};
  }

  /**
   * Latest APPROVED KYC board-photo geo for THIS outlet's own owner partner, if any.
   *
   * M3 TOPOLOGY (owner-group model = "Option B", PARTNER-MULTI-OUTLET.md): each child
   * outlet keeps its OWN operating ChannelPartner; the parent grouping is carried by
   * `Outlet.parentId`, NEVER by `Outlet.partnerId`. So `partnerId` is one-to-one with the
   * outlet in the operating sense, and its latest APPROVED KYC board geo IS that outlet's
   * physical location. (`Outlet.latitude/longitude` columns exist but are never written,
   * so they cannot serve as a per-outlet reference.) Resolution is therefore already
   * per-outlet and correct — left as-is.
   */
  private async outletReferenceGeo(
    clientId: string,
    partnerId: string | null,
  ): Promise<{ lat: number; lng: number } | null> {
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

  // ── Media hashing ─────────────────────────────────────────────────────────────

  /**
   * L1 — assert every CAMERA field's stored key lives under `visibility-media/<clientId>/`
   * so a rep cannot submit (or later have exported) a capture that references an arbitrary
   * or cross-tenant object. A non-string / foreign-prefixed key is a 400.
   */
  /**
   * N1 — photo-view tenants: each submitted CAMERA key must be under the caller's own upload folder
   * (`visibility-media/<cid>/u/<userId>/`) or equal the key the same field held on this capture's previous version.
   * Anything else → 400 "Photo must be taken in this visit."
   */
  private assertPhotosTakenThisVisit(
    user: JwtPayload,
    schema: VisibilityFormSchema,
    values: Record<string, unknown>,
    priorValues: Record<string, unknown>,
  ): void {
    const ownPrefix = `${MEDIA_FOLDER_PREFIX}${user.clientId}/${uploaderSegment(user.sub)}/`;
    for (const f of schema.fields ?? []) {
      if (f.type !== 'CAMERA') continue;
      const v = values[f.id];
      if (v == null || v === '') continue;
      const key = readMediaValue(v).key;
      if (key.startsWith(ownPrefix) && !key.includes('..')) continue;
      const prior = readMediaValue(priorValues[f.id]).key;
      if (prior && key === prior) continue;
      throw new BadRequestException('Photo must be taken in this visit.');
    }
  }

  private assertMediaKeysOwned(
    clientId: string,
    schema: VisibilityFormSchema,
    values: Record<string, unknown>,
  ): void {
    const tenantPrefix = `${MEDIA_FOLDER_PREFIX}${clientId}/`;
    for (const f of schema.fields ?? []) {
      if (f.type !== 'CAMERA') continue;
      const v = values[f.id];
      if (v == null || v === '') continue; // absent/optional — required-ness already validated
      // A value may be a bare key string OR a `{ key, geo }` object (per-photo geotag) —
      // extract the object key BEFORE the tenant-ownership check so a geotagged capture
      // is not rejected as "not a string".
      const key = readMediaValue(v).key;
      // D-F8: every path segment must be real — no "..", ".", or empty segment ("a//b", trailing "/"), so no key can
      // dodge the tenant / guide-folder checks by path tricks (e.g. `<client>/./guide/…` or `<client>//guide/…`).
      const badSegment = key.split('/').some((seg) => seg === '' || seg === '.' || seg === '..');
      if (!key.startsWith(tenantPrefix) || badSegment) {
        throw new BadRequestException(
          `Field "${f.label}" (${f.id}) references an invalid or cross-tenant media key.`,
        );
      }
      // Visibility Guide reference images are readable by every rep of the tenant (capture card / "Expected" line) —
      // they must never be submitted as capture evidence. Any key in the guide folder (well-formed or not) is refused.
      if (isGuideFolderKey(key) || key.startsWith(`${tenantPrefix}guide/`)) {
        throw new BadRequestException(`${f.label}: ${GUIDE_IMAGE_AS_PHOTO_MESSAGE}`);
      }
    }
  }

  /**
   * Download + SHA-256 the tenant-owned CAMERA photos of the submission (outside any
   * transaction). Only keys under this tenant's media folder are fetched — an arbitrary
   * key is never downloaded. Returns the list of hex hashes for recordImageHashes.
   */
  private async hashCaptureMedia(
    clientId: string,
    schema: VisibilityFormSchema,
    values: Record<string, unknown>,
  ): Promise<string[]> {
    const tenantPrefix = `${MEDIA_FOLDER_PREFIX}${clientId}/`;
    const keys: string[] = [];
    for (const f of schema.fields ?? []) {
      if (!MEDIA_FIELD_TYPES.has(f.type)) continue;
      // Extract `.key` via readMediaValue so the hash is stable whether the value is a
      // bare key string or a `{ key, geo }` object (the embedded geo never affects it).
      const key = readMediaValue(values[f.id]).key;
      if (key.startsWith(tenantPrefix)) keys.push(key);
    }
    const hashes: string[] = [];
    for (const key of keys) {
      // Streamed into the hash (memory-safety): the photo is never held whole in memory.
      // Missing / oversize / unreadable object → skipped, exactly as before.
      const file = await this.storage.openBoundedObject(key);
      if (!file) continue;
      const hash = await this.media.computeImageHashFromStream(file.stream);
      if (hash) hashes.push(hash);
    }
    return hashes;
  }
}

/**
 * Strip reserved outlet-context keys (`__…__`) from a client-submitted values map
 * (Design B). The capture service re-injects the SERVER-derived context for clause
 * evaluation only — a client must never be able to supply (and thus spoof) one of these
 * values, e.g. to suppress a `requiredWhen __subProgram__ == X` photo. Pure + module-local.
 */
function stripReservedKeys(
  v: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(v ?? {})) {
    if (/^__.*__$/.test(k)) continue;
    out[k] = val;
  }
  return out;
}

/**
 * Great-circle distance in metres between two lat/lng points (haversine). Pure — kept
 * module-local so the geo-fence math is unit-testable without the DI container.
 */
export function haversineMeters(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
): number {
  const R = 6371000; // Earth radius, metres
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}
