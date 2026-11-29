import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Put,
  Query,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { LimitedFileInterceptor, MEDIA_UPLOAD_MAX_BYTES } from '../common/upload-limits';
import { CurrentUser, JwtPayload } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { RequirePermission } from '../common/decorators/require-permission.decorator';
import { VisibilityGuideService } from './visibility-guide.service';
import {
  CreateGuideCampaignDto,
  CreateGuideVersionDto,
  GuideHistoryQueryDto,
  GuideOutletValuesQueryDto,
  GuidePreviewQueryDto,
  SetGuideSettingsDto,
  UpdateGuideCampaignDto,
  UpdateGuideVersionDto,
} from './dto/visibility-guide.dto';

/**
 * Visibility GUIDE editor API — `/v1/visibility/guide` (VISIBILITY-GUIDE-DESIGN.md §4).
 * GIFSY_ADMIN (assumed into the tenant) + CLIENT_ADMIN, pinned to the caller's clientId — plus GIFSY_STAFF, which
 * RolesGuard defers to @RequirePermission (their GifsyRole must grant it; PermissionGuard is always-on for staff)
 * and which works on a tenant only while assumed into a granted one (service: isGifsyOperator); reads
 * `visibility:read`, writes `visibility:write`. The service re-checks the role, visibility ON and
 * PHOTO_APPROVAL mode (403), pins every id to the caller's client (404) and audits each write.
 * All paths are static under `guide/…` except `:id` on versions / campaigns, so no route collides with
 * the other visibility controllers.
 */
@Controller('visibility/guide')
@Roles('GIFSY_ADMIN', 'CLIENT_ADMIN')
export class VisibilityGuideController {
  constructor(private readonly guide: VisibilityGuideService) {}

  @Get()
  @RequirePermission('visibility:read')
  overview(@CurrentUser() user: JwtPayload) {
    return this.guide.getOverview(user);
  }

  @Put('settings')
  @RequirePermission('visibility:write')
  setSettings(@CurrentUser() user: JwtPayload, @Body() dto: SetGuideSettingsDto) {
    return this.guide.setSettings(user, dto);
  }

  // ── Static reads first ────────────────────────────────────────────────────
  @Get('outlet-values')
  @RequirePermission('visibility:read')
  outletValues(@CurrentUser() user: JwtPayload, @Query() q: GuideOutletValuesQueryDto) {
    return this.guide.getOutletValues(user, q.versionId);
  }

  @Get('preview')
  @RequirePermission('visibility:read')
  preview(@CurrentUser() user: JwtPayload, @Query() q: GuidePreviewQueryDto) {
    return this.guide.preview(user, q);
  }

  @Get('history')
  @RequirePermission('visibility:read')
  history(@CurrentUser() user: JwtPayload, @Query() q: GuideHistoryQueryDto) {
    return this.guide.history(user, q.page ?? 1);
  }

  // ── Media (guide reference images) ────────────────────────────────────────
  @Post('media')
  @RequirePermission('visibility:write')
  @UseInterceptors(LimitedFileInterceptor('file', MEDIA_UPLOAD_MAX_BYTES))
  uploadMedia(@CurrentUser() user: JwtPayload, @UploadedFile() file: Express.Multer.File) {
    return this.guide.uploadImage(user, file);
  }

  // ── Versions ──────────────────────────────────────────────────────────────
  @Post('versions')
  @RequirePermission('visibility:write')
  createVersion(@CurrentUser() user: JwtPayload, @Body() dto: CreateGuideVersionDto) {
    return this.guide.createVersion(user, dto);
  }

  @Get('versions/:id')
  @RequirePermission('visibility:read')
  getVersion(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.guide.getVersion(user, id);
  }

  @Put('versions/:id')
  @RequirePermission('visibility:write')
  updateVersion(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Body() dto: UpdateGuideVersionDto) {
    return this.guide.updateVersion(user, id, dto);
  }

  @Delete('versions/:id')
  @RequirePermission('visibility:write')
  deleteVersion(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.guide.deleteVersion(user, id);
  }

  // ── Campaigns ─────────────────────────────────────────────────────────────
  @Post('campaigns')
  @RequirePermission('visibility:write')
  createCampaign(@CurrentUser() user: JwtPayload, @Body() dto: CreateGuideCampaignDto) {
    return this.guide.createCampaign(user, dto);
  }

  /**
   * Not started: any field. Started: only `endMonth` (>= current IST month), or `endNow: true`, which sets
   * endMonth = current month — still shown this month, stops from next month. Ended / archived: read-only.
   */
  @Put('campaigns/:id')
  @RequirePermission('visibility:write')
  updateCampaign(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Body() dto: UpdateGuideCampaignDto) {
    return this.guide.updateCampaign(user, id, dto);
  }

  /** Only before the campaign starts (afterwards use End now). */
  @Delete('campaigns/:id')
  @RequirePermission('visibility:write')
  deleteCampaign(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.guide.deleteCampaign(user, id);
  }
}
