import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  Req,
  Res,
  StreamableFile,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { streamObjectResponse } from '../common/stream-object';
import { SchemeReportService } from './scheme-report.service';
import { SchemeNotifyService } from './scheme-notify.service';
import { SkipThrottle } from '@nestjs/throttler';
import { CurrentUser, JwtPayload } from '../common/decorators/current-user.decorator';
import { Public, Roles } from '../common/decorators/roles.decorator';
import { RequirePermission } from '../common/decorators/require-permission.decorator';
import { externalOrigin } from '../exports/exports.service';
import { BroadcastDto } from './dto/scheme-notify.dto';

/**
 * Scheme notifications + reports surface (Wave-0 data-collection).
 *
 * Shares the `schemes` base path with SchemesController (Nest registers routes
 * across controllers; the paths here are distinct sub-paths, no collision):
 *   - broadcast/broadcasts               → GIFSY_ADMIN only (D2/D29). RolesGuard
 *                                           is always-on, independent of the RBAC
 *                                           master flag (no @RequirePermission → staff 403).
 *   - report                             → GIFSY_ADMIN, or GIFSY_STAFF holding
 *                                           schemes:read (RBAC Option-X), tenant-pinned.
 *   - report/tenant + enrollments/export → tenant admin read-only (D26/D30),
 *                                           permission-gated (schemes:read/export).
 * All service methods tenant-scope by the caller's clientId.
 */
@Controller('schemes')
export class SchemeReportController {
  constructor(
    private readonly reports: SchemeReportService,
    private readonly notify: SchemeNotifyService,
  ) {}

  /**
   * GET /v1/schemes/media/view?token=<jwt> — PUBLIC tokenized media view (bug 2).
   * LEGACY since 2026-11-21: exports now link to the signed-in viewer page instead; kept so
   * links in earlier downloads keep working until their 30-day token lapses.
   *
   * No JWT auth guard (@Public): the bearer of a valid, unexpired, typ:'schememedia'
   * token may view exactly ONE enrollment-media object for one tenant. A link clicked
   * from a downloaded .xlsx carries no session, so this MUST be public; the token is
   * the sole authority. Streams image/pdf inline; any unsafe mime → octet-stream
   * attachment. ANY failure → bare 404 (no info leak). See viewMediaByToken for the
   * full security contract. Static path declared BEFORE the `:id` routes so Nest never
   * matches 'media' as an :id param (mirrors kyc.controller's documents/view).
   */
  // @SkipThrottle (audit L3): a reviewer's gallery fires one GET per photo through the Next
  // rewrite (one shared IP), so the global 60/min bucket broke images for every reviewer at once.
  // Each request is authorised SOLELY by an HS256-signed, short-lived, single-object token (bad
  // token → bare 404 after one local verify), so — like gift-image — it is exempt.
  @Public()
  @SkipThrottle()
  @Get('media/view')
  async viewMedia(
    @Query('token') token: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    const { stream, size, contentType, inline } = await this.reports.viewMediaByToken(token);
    const disposition = inline ? 'inline' : 'attachment; filename="media"';
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Disposition', disposition);
    // Stop the browser from MIME-sniffing the body back into an executable type.
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // Private capture — never let an intermediary cache the media bytes.
    res.setHeader('Cache-Control', 'no-store');
    return streamObjectResponse(res, { stream, size }, { type: contentType, disposition });
  }

  // ── Notifications (D29) — GIFSY_ADMIN only ────────────────────────────────

  /** POST /v1/schemes/:id/broadcast — send an ad-hoc broadcast + log it. */
  @Post(':id/broadcast')
  @Roles('GIFSY_ADMIN')
  broadcast(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: BroadcastDto,
  ) {
    return this.notify.broadcast(user, id, dto);
  }

  /** POST /v1/schemes/:id/broadcast/preview — dry-run recipient count (no send, no log). */
  @Post(':id/broadcast/preview')
  @Roles('GIFSY_ADMIN')
  previewBroadcast(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: BroadcastDto,
  ) {
    return this.notify.previewBroadcast(user, id, dto);
  }

  /** GET /v1/schemes/:id/broadcasts — broadcast send history. */
  @Get(':id/broadcasts')
  @Roles('GIFSY_ADMIN')
  listBroadcasts(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.notify.listBroadcasts(user, id);
  }

  // ── Reports (D26) ─────────────────────────────────────────────────────────

  /**
   * GET /v1/schemes/:id/report — full Gifsy admin report.
   * RBAC Option-X: @RequirePermission lets RolesGuard admit a GIFSY_STAFF holding `schemes:read` (PermissionGuard then
   * enforces it, fail-closed). Scoping is the service's platformWide-aware lookup: a staff is never platform-wide, so
   * an ASSUMED staff reads only the assumed tenant's schemes and an UN-assumed staff (home clientId 'gifsy') gets 404.
   */
  @Get(':id/report')
  @Roles('GIFSY_ADMIN')
  @RequirePermission('schemes:read')
  gifsyReport(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.reports.gifsyReport(user, id);
  }

  /** GET /v1/schemes/:id/report/tenant — tenant admin read-only report (D26). */
  @Get(':id/report/tenant')
  @Roles('GIFSY_ADMIN', 'CLIENT_ADMIN')
  @RequirePermission('schemes:read')
  tenantReport(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.reports.tenantReport(user, id);
  }

  /**
   * GET /v1/schemes/:id/report/export — xlsx with signed-in "Open photo" / "Open file" links
   * (scheme-media-link.ts → the platform page /schemes/photo?key=…).
   *
   * Mounted under `:id/report/...` (NOT `:id/enrollments/...`) so it never shadows
   * the enrollment stream's `:id/enrollments/:enrollmentId` param route. Surfaces raw
   * captured values + media links. GIFSY_ADMIN OR a tenant CLIENT_ADMIN — but the
   * service HARD-SCOPES a non-GIFSY caller to their OWN tenant (the scheme lookup adds
   * `clientId: user.clientId`, so a foreign schemeId 404s and the export can only ever
   * contain the caller's own tenant's enrollments). CLIENT_ADMIN already holds
   * `schemes:export` (see rbac/can.ts). Tenants also have the aggregate
   * `:id/report/tenant` for the coverage-only view.
   */
  @Get(':id/report/export')
  @Roles('GIFSY_ADMIN', 'CLIENT_ADMIN')
  @RequirePermission('schemes:export')
  exportEnrollments(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Req() req: Request,
  ) {
    // Media links point at the tenant's portal host from SERVER config (tenantPortalLink); the
    // request's external origin is used only in a LOCAL environment (one local FE).
    return this.reports.exportEnrollments(user, id, externalOrigin(req));
  }
}
