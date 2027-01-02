import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Res,
  StreamableFile,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import type { Response } from 'express';
import { CurrentUser, JwtPayload } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { LimitedFileInterceptor, MEDIA_UPLOAD_MAX_BYTES, SPREADSHEET_UPLOAD_MAX_BYTES } from '../../common/upload-limits';
import { VisibilityMediaService } from '../visibility-media.service';
import { UpsertVisibilityFormDto } from '../dto/visibility-admin.dto';
import { VisibilityCampaignService, campaignMediaViewUrl } from './visibility-campaign.service';
import {
  CampaignOutletConfirmDto,
  CampaignOutletFilterDto,
  CampaignOutletListQueryDto,
  CampaignOutletRemoveDto,
  CreateVisibilityCampaignDto,
  UpdateVisibilityCampaignDto,
  VisibilityCampaignListQueryDto,
} from './visibility-campaign.dto';
import type { SampleImageUploadResponse } from './campaigns.contract';

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/** The roles that manage campaigns (GIFSY_ADMIN must be ASSUMED into the client — enforced by the service). */
export const VISIBILITY_CAMPAIGN_ROLES = ['GIFSY_ADMIN', 'CLIENT_ADMIN'] as const;

/**
 * /v1/visibility/campaigns/* — visibility campaigns (VISIBILITY-CAMPAIGNS-DESIGN.md "API contract (Phase 1)").
 * GIFSY_ADMIN (assumed) + CLIENT_ADMIN. Every route: the service's `access` refuses with 403 CAMPAIGNS_OFF_MESSAGE
 * unless the tenant's visibility is on (PHOTO_APPROVAL) AND `visibilityConfig.campaigns === true` — so a tenant without
 * the switch (Bajaj) gets nothing here.
 * Route order: `POST sample-images` has no `POST :id` sibling; `GET switch-summary` is declared before `GET :id`, so
 * nothing is swallowed. `switch-summary` is the ONE route answered with the switch off (assumed Gifsy admin only).
 */
@Controller('visibility/campaigns')
@Roles(...VISIBILITY_CAMPAIGN_ROLES)
export class VisibilityCampaignController {
  constructor(
    private readonly campaigns: VisibilityCampaignService,
    private readonly media: VisibilityMediaService,
  ) {}

  @Get()
  @RequirePermission('visibility:read')
  list(@CurrentUser() user: JwtPayload, @Query() q: VisibilityCampaignListQueryDto) {
    return this.campaigns.list(user, q);
  }

  @Post()
  @RequirePermission('visibility:write')
  create(@CurrentUser() user: JwtPayload, @Body() dto: CreateVisibilityCampaignDto) {
    return this.campaigns.create(user, dto);
  }

  /** Reference image upload — images only, stored under the tenant's guide media folder (auth-gated view). */
  @Post('sample-images')
  @RequirePermission('visibility:write')
  @UseInterceptors(LimitedFileInterceptor('file', MEDIA_UPLOAD_MAX_BYTES))
  async uploadSampleImage(
    @CurrentUser() user: JwtPayload,
    @UploadedFile() file: Express.Multer.File,
  ): Promise<SampleImageUploadResponse> {
    await this.campaigns.access(user);
    const { key } = await this.media.uploadMedia(user, file, { folder: 'guide' });
    return { key, viewUrl: campaignMediaViewUrl(key) };
  }

  /**
   * U7: numbers for the switch confirm dialog (assumed GIFSY_ADMIN; answered with the switch on OR off). Declared
   * BEFORE `GET :id` so the static segment is never read as a campaign id.
   */
  @Get('switch-summary')
  @RequirePermission('visibility:read')
  switchSummary(@CurrentUser() user: JwtPayload) {
    return this.campaigns.switchSummary(user);
  }

  @Get(':id')
  @RequirePermission('visibility:read')
  get(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.campaigns.get(user, id);
  }

  @Patch(':id')
  @RequirePermission('visibility:write')
  update(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Body() dto: UpdateVisibilityCampaignDto) {
    return this.campaigns.update(user, id, dto);
  }

  @Post(':id/end')
  @RequirePermission('visibility:write')
  endNow(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.campaigns.endNow(user, id);
  }

  @Post(':id/archive')
  @RequirePermission('visibility:write')
  archive(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.campaigns.archive(user, id);
  }

  @Post(':id/unarchive')
  @RequirePermission('visibility:write')
  unarchive(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.campaigns.unarchive(user, id);
  }

  /** multipart `file` (.xlsx with an "Outlet code" column) OR a JSON filter body. */
  @Post(':id/outlets/preview')
  @RequirePermission('visibility:write')
  @UseInterceptors(LimitedFileInterceptor('file', SPREADSHEET_UPLOAD_MAX_BYTES))
  previewOutlets(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Body() filter: CampaignOutletFilterDto,
  ) {
    return this.campaigns.previewOutlets(user, id, file, file ? undefined : filter);
  }

  @Post(':id/outlets/confirm')
  @RequirePermission('visibility:write')
  confirmOutlets(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Body() dto: CampaignOutletConfirmDto) {
    return this.campaigns.confirmOutlets(user, id, dto.previewId);
  }

  @Get(':id/outlets/preview/:previewId/refused.xlsx')
  @RequirePermission('visibility:read')
  async refusedXlsx(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Param('previewId') previewId: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    const { buffer, filename } = await this.campaigns.refusedXlsx(user, id, previewId);
    res.setHeader('Cache-Control', 'private, no-store');
    return new StreamableFile(buffer, { type: XLSX_TYPE, disposition: `attachment; filename="${filename}"` });
  }

  @Get(':id/outlets')
  @RequirePermission('visibility:read')
  listOutlets(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Query() q: CampaignOutletListQueryDto) {
    return this.campaigns.listOutlets(user, id, q);
  }

  @Post(':id/outlets/remove')
  @RequirePermission('visibility:write')
  removeOutlets(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Body() dto: CampaignOutletRemoveDto) {
    return this.campaigns.removeOutlets(user, id, {
      outletIds: dto.outletIds,
      matching: dto.matching,
      expectedTotal: dto.expectedTotal,
    });
  }

  @Get(':id/history')
  @RequirePermission('visibility:read')
  history(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.campaigns.history(user, id);
  }

  @Get(':id/form')
  @RequirePermission('visibility:read')
  getForm(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.campaigns.getForm(user, id);
  }

  @Put(':id/form/draft')
  @RequirePermission('visibility:write')
  saveFormDraft(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Body() dto: UpsertVisibilityFormDto) {
    return this.campaigns.saveFormDraft(user, id, dto.formSchema);
  }

  @Post(':id/form/publish')
  @RequirePermission('visibility:write')
  publishForm(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.campaigns.publishForm(user, id);
  }
}
