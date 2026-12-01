import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { LimitedFileInterceptor, SPREADSHEET_UPLOAD_MAX_BYTES } from '../common/upload-limits';
import { Throttle } from '@nestjs/throttler';
import { SchemeAdminService } from './scheme-admin.service';
import { CurrentUser, JwtPayload } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { RequirePermission } from '../common/decorators/require-permission.decorator';
import { externalOrigin } from '../exports/exports.service';
import type { Request } from 'express';
import {
  CreateSchemeAdminDto,
  RosterQueryDto,
  RosterRemoveDto,
  RosterRemoveUploadDto,
  RosterUploadDto,
  SetAudienceDto,
  SetSchemeStatusDto,
  TestWhatsappConfirmDto,
  UpdateSchemeAdminDto,
  UpsertEnrollmentFormAdminDto,
} from './dto/scheme-admin.dto';

/**
 * Scheme ADMIN authoring API — Wave-0 scheme data-collection (§13.4).
 *
 * GIFSY_ADMIN only (D2). `@Roles('GIFSY_ADMIN')` is the real gate — RolesGuard is
 * always-on and independent of the RBAC master-flag; a GIFSY_ADMIN passes every
 * @RequirePermission check regardless. Responses are enveloped by the global
 * TransformInterceptor. The enroll / enrollments-view / export / reject / broadcast
 * / report endpoints in §13.4 belong to other streams and are not defined here.
 *
 * NOTE: these endpoint paths intentionally overlap the reward-era SchemesController
 * (POST /schemes, PATCH /schemes/:id, …). The module wiring / retirement of the old
 * routes is done by the orchestrator (this stream owns new files only).
 */
@Controller('schemes')
export class SchemeAdminController {
  constructor(private readonly admin: SchemeAdminService) {}

  /** POST /v1/schemes — create as DRAFT (default) or ACTIVE. */
  @Post()
  @Roles('GIFSY_ADMIN')
  @RequirePermission('schemes:write')
  create(@CurrentUser() user: JwtPayload, @Body() dto: CreateSchemeAdminDto) {
    return this.admin.create(user, dto);
  }

  /**
   * POST /v1/schemes/:id/copy — copy a scheme's SETUP (details, dates, form, audience rules,
   * WhatsApp confirmation) into a new DRAFT in the SAME tenant. Never the roster, enrollments,
   * submissions, media, broadcasts or history. Gated EXACTLY like create (same @Roles +
   * permission; tenant = the caller's JWT clientId, so a scheme in another tenant is a 404).
   * Returns `{ scheme, sourceSchemeId, notes[] }` — every adjustment / omission, for the admin.
   */
  @Post(':id/copy')
  @Roles('GIFSY_ADMIN')
  @RequirePermission('schemes:write')
  copy(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.admin.copy(user, id);
  }

  /** PATCH /v1/schemes/:id — edit-in-place (no duplicate). */
  @Patch(':id')
  @Roles('GIFSY_ADMIN')
  @RequirePermission('schemes:write')
  update(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: UpdateSchemeAdminDto,
  ) {
    return this.admin.update(user, id, dto);
  }

  /**
   * POST /v1/schemes/:id/whatsapp-confirm/test — fire a TEST WhatsApp for the scheme's
   * SAVED metadata.whatsappConfirm config, to a typed number, with sample/provided variable
   * values. No enrollment is created and no partner data is touched. Validation problems
   * (config not enabled / blank template / bad phone / value-count mismatch) 400; the send
   * outcome (dormant / sent / MSG91 error) is returned as a 200 result.
   */
  @Post(':id/whatsapp-confirm/test')
  @Roles('GIFSY_ADMIN')
  @RequirePermission('schemes:write')
  // Real, billable WhatsApp send → tighten beyond the global 60/min (mirrors the auth
  // OTP endpoints), so an admin token can't be driven to burn MSG91 credits at scale.
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  testWhatsappConfirm(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: TestWhatsappConfirmDto,
  ) {
    return this.admin.testWhatsappConfirm(user, id, dto);
  }

  /** PATCH /v1/schemes/:id/status — activate / pause (valid SchemeStatus only). */
  @Patch(':id/status')
  @Roles('GIFSY_ADMIN')
  @RequirePermission('schemes:write')
  setStatus(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: SetSchemeStatusDto,
  ) {
    return this.admin.setStatus(user, id, dto);
  }

  /** PUT /v1/schemes/:id/enrollment-form — versioned upsert (appends a snapshot, D11). */
  @Put(':id/enrollment-form')
  @Roles('GIFSY_ADMIN')
  @RequirePermission('schemes:write')
  upsertEnrollmentForm(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: UpsertEnrollmentFormAdminDto,
  ) {
    return this.admin.upsertEnrollmentForm(user, id, dto);
  }

  /** POST /v1/schemes/:id/audience — store audienceConfig + materialize a frozen snapshot. */
  @Post(':id/audience')
  @Roles('GIFSY_ADMIN')
  @RequirePermission('schemes:write')
  setAudience(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: SetAudienceDto,
  ) {
    return this.admin.setAudience(user, id, dto);
  }

  /** POST /v1/schemes/:id/roster/upload — Mode-B Excel roster (chunked, dedup). */
  @Post(':id/roster/upload')
  @Roles('GIFSY_ADMIN')
  @RequirePermission('schemes:write')
  @UseInterceptors(
    LimitedFileInterceptor('file', SPREADSHEET_UPLOAD_MAX_BYTES, {
      fileFilter: (_req, file, cb) =>
        /\.(xlsx|xls)$/i.test(file.originalname)
          ? cb(null, true)
          : cb(new Error('Only .xlsx / .xls roster files are accepted'), false),
    }),
  )
  uploadRoster(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @UploadedFile() file: Express.Multer.File,
    @Body() dto: RosterUploadDto,
  ) {
    return this.admin.uploadRoster(user, id, file, dto);
  }

  /** GET /v1/schemes/:id/roster — paginated roster listing. */
  @Get(':id/roster')
  @Roles('GIFSY_ADMIN')
  @RequirePermission('schemes:read')
  getRoster(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Query() query: RosterQueryDto,
  ) {
    return this.admin.getRoster(user, id, query);
  }

  /** GET /v1/schemes/:id/roster/export — full roster as an xlsx download (no pagination). */
  @Get(':id/roster/export')
  @Roles('GIFSY_ADMIN')
  @RequirePermission('schemes:read')
  getRosterExport(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Req() req: Request) {
    return this.admin.getRosterExport(user, id, externalOrigin(req));
  }

  /**
   * GET /v1/schemes/:id/prefill-sources — the form-builder "Prefill from" dropdown
   * options: the scheme's distinct roster Excel columns + the curated outlet-field catalog (H1).
   */
  @Get(':id/prefill-sources')
  @Roles('GIFSY_ADMIN')
  @RequirePermission('schemes:read')
  getPrefillSources(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.admin.getPrefillSources(user, id);
  }

  /**
   * GET /v1/schemes/:id/facet-values — distinct outlet-master facet values for the
   * audience builder + report filters (zones/programs/categories/states/outlet types).
   */
  @Get(':id/facet-values')
  @Roles('GIFSY_ADMIN')
  @RequirePermission('schemes:read')
  getFacetValues(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.admin.getFacetValues(user, id);
  }

  /**
   * POST /v1/schemes/:id/roster/remove — soft-remove roster rows (set deletedAt) so
   * each disappears from every read. Idempotent; returns { removed, removedWithEnrollment, notFound }.
   */
  @Post(':id/roster/remove')
  @Roles('GIFSY_ADMIN')
  @RequirePermission('schemes:write')
  removeRoster(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: RosterRemoveDto,
  ) {
    return this.admin.removeRoster(user, id, dto);
  }

  /**
   * POST /v1/schemes/:id/roster/remove-upload — bulk-remove roster rows by uploading an
   * Excel of Outlet IDs (same sheet format as upload; only the id column is read). Body
   * `dryRun=true` returns a resolve-only preview (no writes); `dryRun=false` performs the
   * soft-delete. Recoverable via /roster/restore. GIFSY-only, own-scheme scoped.
   */
  @Post(':id/roster/remove-upload')
  @Roles('GIFSY_ADMIN')
  @RequirePermission('schemes:write')
  @UseInterceptors(
    LimitedFileInterceptor('file', SPREADSHEET_UPLOAD_MAX_BYTES, {
      fileFilter: (_req, file, cb) =>
        /\.(xlsx|xls)$/i.test(file.originalname)
          ? cb(null, true)
          : cb(new Error('Only .xlsx / .xls files are accepted'), false),
    }),
  )
  removeRosterByUpload(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @UploadedFile() file: Express.Multer.File,
    @Body() dto: RosterRemoveUploadDto,
  ) {
    return this.admin.removeRosterByUpload(user, id, file, dto);
  }

  /**
   * POST /v1/schemes/:id/roster/restore — restore soft-removed roster rows (clear deletedAt).
   * Idempotent; returns { restored, notFound }.
   */
  @Post(':id/roster/restore')
  @Roles('GIFSY_ADMIN')
  @RequirePermission('schemes:write')
  restoreRoster(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: RosterRemoveDto,
  ) {
    return this.admin.restoreRoster(user, id, dto);
  }

  /** GET /v1/schemes/:id/roster/removed — paginated list of removed roster rows (restore panel). */
  @Get(':id/roster/removed')
  @Roles('GIFSY_ADMIN')
  @RequirePermission('schemes:read')
  getRemovedRoster(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Query() query: RosterQueryDto,
  ) {
    return this.admin.getRemovedRoster(user, id, query);
  }
}
