import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { LimitedFileInterceptor, MEDIA_UPLOAD_MAX_BYTES } from '../common/upload-limits';
import { VisibilityCaptureService } from './visibility-capture.service';
import { CurrentUser, JwtPayload } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { RequirePermission } from '../common/decorators/require-permission.decorator';
import { FenceDistanceDto, ResubmitCaptureDto, SubmitCaptureDto } from './dto/visibility-capture.dto';

/**
 * Visibility (POSM) SALES capture API — front-line sales roles (D8). Base path
 * `/v1/visibility`. The service enforces `visibilityEnabled` + PHOTO_APPROVAL mode +
 * allowed-level + downline reach (fail-closed); a non-allowed level can still read
 * status (canCapture:false) but a submit 403s.
 *
 * ROUTE ORDERING: static segments (`sales/eligible`, `capture`, `outlet/:outletId/status`,
 * `captures/:id/resubmit`) do not collide with Stream A's `captures/media` /
 * `config|form|outlets`. This controller owns NO bare `captures/:id` GET.
 */
const SALES_CAPTURE_ROLES = [
  'SALES_HO',
  'SALES_STATE_HEAD',
  'SALES_ASM',
  'SALES_SO',
  'SALES_ISR',
] as const;

@Controller('visibility')
@Roles(...SALES_CAPTURE_ROLES)
export class VisibilityCaptureController {
  constructor(private readonly capture: VisibilityCaptureService) {}

  // ── In-scope downline outlets + current-window status ──────────────────────
  @Get('sales/eligible')
  @RequirePermission('visibility:read')
  eligible(@CurrentUser() user: JwtPayload) {
    return this.capture.getSalesEligible(user);
  }

  // ── Active capture form schema (sales-safe read; GIFSY owns authoring) ───────
  @Get('sales/form')
  @RequirePermission('visibility:read')
  salesForm(
    @CurrentUser() user: JwtPayload,
    @Query('outletId') outletId?: string,
    @Query('campaignId') campaignId?: string,
  ) {
    // Visibility-campaigns tenants: `campaignId` = the capture STREAM (absent = the standing / tenant form; set = that
    // campaign's published form, `outletId` required). Switch off: `outletId` ignored, a `campaignId` → 400.
    return this.capture.getSalesForm(user, outletId, campaignId);
  }

  // ── One outlet: all windows of the current month ───────────────────────────
  @Get('outlet/:outletId/status')
  @RequirePermission('visibility:read')
  outletStatus(
    @CurrentUser() user: JwtPayload,
    @Param('outletId') outletId: string,
    @Query('campaignId') campaignId?: string,
  ) {
    // Visibility-campaigns tenants: `campaignId` = the stream whose windows are shown (absent = standing).
    return this.capture.getOutletStatus(user, outletId, campaignId);
  }

  // ── Visibility Guide: what to photograph at this outlet this month (display only) ──
  // Static `sales/outlets/…` prefix: no collision with the admin `outlets` list or any `:id` route.
  @Get('sales/outlets/:outletId/guide')
  @RequirePermission('visibility:read')
  outletGuide(
    @CurrentUser() user: JwtPayload,
    @Param('outletId') outletId: string,
    @Query('campaignId') campaignId?: string,
  ) {
    // Visibility-campaigns tenants: `campaignId` = the stream (its campaign form's photos); absent = standing.
    return this.capture.getOutletGuide(user, outletId, campaignId);
  }

  // ── One capture's CURRENT photos (sales photo view — tenant-scoped via salesPhotoViewLevels) ──
  // Static `sales/captures/…` prefix: never collides with the review controller's `captures/:id`.
  @Get('sales/captures/:captureId/photos')
  @RequirePermission('visibility:read')
  capturePhotos(@CurrentUser() user: JwtPayload, @Param('captureId') captureId: string) {
    return this.capture.getSalesCapturePhotos(user, captureId);
  }

  /** Previous attempts (owner 2026-12-22): every photo each field of this capture held this window + its decision. */
  @Get('sales/captures/:captureId/history')
  @RequirePermission('visibility:read')
  captureHistory(@CurrentUser() user: JwtPayload, @Param('captureId') captureId: string) {
    return this.capture.getSalesCaptureHistory(user, captureId);
  }

  // ── Capture-photo upload (sales-reachable; returns the stored key for a CAMERA field) ──
  // The GIFSY `POST media` route (admin form-builder sample images) is unchanged; this is
  // the SALES capture-photo upload. Static two-segment path — no `:id` collision.
  @Post('sales/media')
  @RequirePermission('visibility:write')
  @UseInterceptors(LimitedFileInterceptor('file', MEDIA_UPLOAD_MAX_BYTES))
  uploadMedia(
    @CurrentUser() user: JwtPayload,
    @UploadedFile() file: Express.Multer.File,
  ) {
    return this.capture.uploadCaptureMedia(user, file);
  }

  // ── DISPLAY ONLY: the fence's distance for one phone fix (the rep's "Distance from outlet" line) ──
  // POST (the fix travels in the body, never in a URL / access log). Writes nothing; submit re-runs the fence.
  // Returns ONLY { distanceMeters, radiusMeters } — never the outlet's coordinates.
  // Throttle: TIGHTER than the global 60/min default — 20/min, keyed PER USER by the global IdentityThrottlerGuard
  // (never a shared IP bucket). One call per fenced photo (2–3 per outlet, plus retakes) fits easily; it bounds
  // distance-probing (trilaterating an outlet's position from many fixes). A 429 shows the rep "Couldn't check the
  // distance — it will be checked when you submit"; the submit itself still runs the fence.
  @Post('sales/fence-distance')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @RequirePermission('visibility:write')
  fenceDistance(@CurrentUser() user: JwtPayload, @Body() dto: FenceDistanceDto) {
    return this.capture.getFenceDistance(user, dto);
  }

  // ── Submit a capture (window-key + geo-fence computed server-side) ──────────
  @Post('capture')
  @RequirePermission('visibility:write')
  submit(@CurrentUser() user: JwtPayload, @Body() dto: SubmitCaptureDto) {
    return this.capture.submitCapture(user, dto);
  }

  // ── Resubmit after a rejection ─────────────────────────────────────────────
  @Post('captures/:id/resubmit')
  @RequirePermission('visibility:write')
  resubmit(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: ResubmitCaptureDto,
  ) {
    return this.capture.resubmitCapture(user, id, dto);
  }
}
