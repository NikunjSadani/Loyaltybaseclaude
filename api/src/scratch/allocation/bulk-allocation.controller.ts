import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  StreamableFile,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { LimitedFileInterceptor, SPREADSHEET_UPLOAD_MAX_BYTES } from '../../common/upload-limits';
import { CurrentUser, JwtPayload } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { ScratchFeatureGuard } from '../scratch-feature.guard';
import { SCRATCH_GIFSY_ROLES, SCRATCH_HO_ROLES } from '../scratch.types';
import { ScratchBulkAllocationService } from './bulk-allocation.service';
import { ScratchBulkAllocationConfirmDto } from './dto/bulk-allocation.dto';

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
/** Pool operators only: the brand's CLIENT_ADMIN + an assumed GIFSY_ADMIN (the guard refuses un-assumed Gifsy; no permission ⇒ GIFSY_STAFF refused). */
export const SCRATCH_BULK_ALLOCATION_ROLES = [...SCRATCH_HO_ROLES, ...SCRATCH_GIFSY_ROLES] as const;
/** Same budget as the outlet-list upload: 10 a minute per signed-in user (IdentityThrottlerGuard). */
export const SCRATCH_BULK_ALLOCATION_THROTTLE = { default: { limit: 10, ttl: 60_000 } };

/**
 * /v1/scratch/campaigns/:campaignId/bulk-allocations — allocate from the campaign pool with Excel (owner 2026-12-07/08).
 * ScratchFeatureGuard: module flag on (404), un-assumed Gifsy ⇒ 400. The service re-checks role + tenant; the confirm
 * refuses a closed campaign (same rule as a single allocation, OQ-14) and queues the run in the BACKGROUND (Downloads).
 */
@Controller('scratch/campaigns/:campaignId/bulk-allocations')
@UseGuards(ScratchFeatureGuard)
export class ScratchBulkAllocationController {
  constructor(private readonly svc: ScratchBulkAllocationService) {}

  @Get('template.xlsx')
  @Roles(...SCRATCH_BULK_ALLOCATION_ROLES)
  async template(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string): Promise<StreamableFile> {
    const { buffer, filename } = await this.svc.template(user, campaignId);
    return new StreamableFile(buffer, { type: XLSX_TYPE, disposition: `attachment; filename="${filename}"` });
  }

  /** Classify every row — nothing moves. The preview (with the file's rows) is recorded; its id comes back on confirm. */
  @Post('preview')
  @HttpCode(HttpStatus.OK)
  @Roles(...SCRATCH_BULK_ALLOCATION_ROLES)
  @Throttle(SCRATCH_BULK_ALLOCATION_THROTTLE)
  @UseInterceptors(LimitedFileInterceptor('file', SPREADSHEET_UPLOAD_MAX_BYTES))
  preview(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @UploadedFile() file: Express.Multer.File) {
    return this.svc.preview(user, campaignId, file);
  }

  /** Preview step: every rejected row of this file, as Excel. */
  @Post('preview/not-applied.xlsx')
  @HttpCode(HttpStatus.OK)
  @Roles(...SCRATCH_BULK_ALLOCATION_ROLES)
  @Throttle(SCRATCH_BULK_ALLOCATION_THROTTLE)
  @UseInterceptors(LimitedFileInterceptor('file', SPREADSHEET_UPLOAD_MAX_BYTES))
  async previewNotApplied(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @UploadedFile() file: Express.Multer.File): Promise<StreamableFile> {
    const { buffer, filename } = await this.svc.previewNotAppliedXlsx(user, campaignId, file);
    return new StreamableFile(buffer, { type: XLSX_TYPE, disposition: `attachment; filename="${filename}"` });
  }

  /** Queue the background run (202). Rows already allocated by this file are never allocated twice. */
  @Post('confirm')
  @HttpCode(HttpStatus.ACCEPTED)
  @Roles(...SCRATCH_BULK_ALLOCATION_ROLES)
  @Throttle(SCRATCH_BULK_ALLOCATION_THROTTLE)
  confirm(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Body() dto: ScratchBulkAllocationConfirmDto) {
    return this.svc.confirm(user, campaignId, dto);
  }

  /** The campaign's latest run (last 24 h, anyone's in the brand) — the screen shows it after a reload. */
  @Get('runs/latest')
  @Roles(...SCRATCH_BULK_ALLOCATION_ROLES)
  latest(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string) {
    return this.svc.latest(user, campaignId);
  }

  /** Live progress of one run (polled by the screen). */
  @Get('runs/:runId')
  @Roles(...SCRATCH_BULK_ALLOCATION_ROLES)
  progress(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Param('runId') runId: string) {
    return this.svc.progress(user, campaignId, runId);
  }
}
