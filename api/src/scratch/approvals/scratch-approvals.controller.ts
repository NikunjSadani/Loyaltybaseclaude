import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  StreamableFile,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { LimitedFileInterceptor, SPREADSHEET_UPLOAD_MAX_BYTES } from '../../common/upload-limits';
import { CurrentUser, JwtPayload } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { ScratchFeatureGuard } from '../scratch-feature.guard';
import { SCRATCH_GIFSY_ROLES, SCRATCH_HO_ROLES, SCRATCH_MIS_ROLES } from '../scratch.types';
import { ScratchApprovalsService } from './scratch-approvals.service';
import {
  ScratchApprovalConfirmDto,
  ScratchApprovalFiltersDto,
  ScratchApprovalListQueryDto,
  ScratchApproveDto,
  ScratchRejectDto,
} from './dto/scratch-approvals.dto';

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/**
 * HO (CLIENT_ADMIN, D9) + assumed GIFSY_ADMIN — design §5.2 *1b* — plus MIS_USER, which the SERVICE admits ONLY with a
 * live "Can approve scratch cards" grant in its tenant (owner 2026-12-07; any other MIS user gets 403). No SALES, no
 * GIFSY_STAFF.
 */
export const SCRATCH_APPROVER_ROLES = [...SCRATCH_HO_ROLES, ...SCRATCH_GIFSY_ROLES, ...SCRATCH_MIS_ROLES] as const;

/**
 * /v1/scratch/campaigns/:campaignId/approvals (WP-B1). ScratchFeatureGuard: module flag on (404), un-assumed Gifsy ⇒
 * 400. Works after switch-off / end date (OQ-9) — no campaign-live check. The service re-checks role + tenant.
 */
@Controller('scratch/campaigns/:campaignId/approvals')
@UseGuards(ScratchFeatureGuard)
export class ScratchApprovalsController {
  constructor(private readonly svc: ScratchApprovalsService) {}

  @Get()
  @Roles(...SCRATCH_APPROVER_ROLES)
  list(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Query() q: ScratchApprovalListQueryDto) {
    return this.svc.list(user, campaignId, q);
  }

  /** Read-only download (AuditLog EXPORT) — includes "not in list"; Decision columns blank for filling in. */
  @Get('export.xlsx')
  @Roles(...SCRATCH_APPROVER_ROLES)
  async export(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Query() q: ScratchApprovalFiltersDto): Promise<StreamableFile> {
    const { buffer, filename } = await this.svc.exportXlsx(user, campaignId, q);
    return new StreamableFile(buffer, { type: XLSX_TYPE, disposition: `attachment; filename="${filename}"` });
  }

  /** Preview — no card is touched; the preview is recorded (its id must come back on confirm). Every row that would
   * not be applied is counted; the screen gets the first rows, the full list is the not-applied Excel below. */
  @Post('import')
  @HttpCode(HttpStatus.OK)
  @Roles(...SCRATCH_APPROVER_ROLES)
  @UseInterceptors(LimitedFileInterceptor('file', SPREADSHEET_UPLOAD_MAX_BYTES))
  preview(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @UploadedFile() file: Express.Multer.File) {
    return this.svc.importPreview(user, campaignId, file);
  }

  /** Preview step: every row of this file that would not be applied, as Excel (the full list). */
  @Post('import/not-applied.xlsx')
  @HttpCode(HttpStatus.OK)
  @Roles(...SCRATCH_APPROVER_ROLES)
  @UseInterceptors(LimitedFileInterceptor('file', SPREADSHEET_UPLOAD_MAX_BYTES))
  async previewNotApplied(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @UploadedFile() file: Express.Multer.File): Promise<StreamableFile> {
    const { buffer, filename } = await this.svc.previewNotAppliedXlsx(user, campaignId, file);
    return new StreamableFile(buffer, { type: XLSX_TYPE, disposition: `attachment; filename="${filename}"` });
  }

  /** Apply — the SAME file again + the preview's fileSha256 + previewId (a changed / un-previewed file is refused). */
  @Post('import/confirm')
  @HttpCode(HttpStatus.OK)
  @Roles(...SCRATCH_APPROVER_ROLES)
  @UseInterceptors(LimitedFileInterceptor('file', SPREADSHEET_UPLOAD_MAX_BYTES))
  confirm(
    @CurrentUser() user: JwtPayload,
    @Param('campaignId') campaignId: string,
    @UploadedFile() file: Express.Multer.File,
    @Body() dto: ScratchApprovalConfirmDto,
  ) {
    return this.svc.importConfirm(user, campaignId, file, dto.fileSha256, dto.previewId);
  }

  /** After an import: every row it did not apply, as Excel (from the stored import record). */
  @Get('imports/:importId/not-applied.xlsx')
  @Roles(...SCRATCH_APPROVER_ROLES)
  async importNotApplied(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Param('importId') importId: string): Promise<StreamableFile> {
    const { buffer, filename } = await this.svc.importNotAppliedXlsx(user, campaignId, importId);
    return new StreamableFile(buffer, { type: XLSX_TYPE, disposition: `attachment; filename="${filename}"` });
  }
}

/** /v1/scratch/cards/:cardId/approve|reject (WP-B1) — one card; conditional on PENDING; reject needs a remark. */
@Controller('scratch/cards')
@UseGuards(ScratchFeatureGuard)
export class ScratchCardDecisionController {
  constructor(private readonly svc: ScratchApprovalsService) {}

  @Post(':cardId/approve')
  @HttpCode(HttpStatus.OK)
  @Roles(...SCRATCH_APPROVER_ROLES)
  approve(@CurrentUser() user: JwtPayload, @Param('cardId') cardId: string, @Body() dto: ScratchApproveDto) {
    return this.svc.decideOne(user, cardId, 'APPROVED', dto.remark, dto.redemptionId);
  }

  @Post(':cardId/reject')
  @HttpCode(HttpStatus.OK)
  @Roles(...SCRATCH_APPROVER_ROLES)
  reject(@CurrentUser() user: JwtPayload, @Param('cardId') cardId: string, @Body() dto: ScratchRejectDto) {
    return this.svc.decideOne(user, cardId, 'REJECTED', dto.remark, dto.redemptionId);
  }
}
