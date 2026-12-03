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
import { SCRATCH_GIFSY_ROLES } from '../scratch.types';
import { ScratchPayoutsService } from './scratch-payouts.service';
import { ScratchOutletMessagesService } from './scratch-outlet-messages.service';
import {
  ScratchCreatePayoutExportDto,
  ScratchPayoutImportConfirmDto,
  ScratchPayoutOutletQueryDto,
  ScratchUpiCorrectionDto,
} from './dto/scratch-payouts.dto';

/** Assumed GIFSY_ADMIN only (design §5.2 *1b*). No HO, MIS, SALES or GIFSY_STAFF. */
export const SCRATCH_PAYOUT_ROLES = [...SCRATCH_GIFSY_ROLES] as const;

/**
 * /v1/scratch/campaigns/:campaignId/… payments (WP-B2). ScratchFeatureGuard: module flag on (404), un-assumed Gifsy ⇒
 * 400. Works after switch-off / end date (OQ-9) — no campaign-live check. The services re-check role + tenant.
 */
@Controller('scratch/campaigns/:campaignId')
@UseGuards(ScratchFeatureGuard)
export class ScratchPayoutsController {
  constructor(
    private readonly svc: ScratchPayoutsService,
    private readonly messages: ScratchOutletMessagesService,
  ) {}

  @Get('payouts')
  @Roles(...SCRATCH_PAYOUT_ROLES)
  overview(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string) {
    return this.svc.overview(user, campaignId);
  }

  /** §5.2a: creates a numbered payment file and claims the eligible cards (conditional update). */
  @Post('payouts/exports')
  @HttpCode(HttpStatus.CREATED)
  @Roles(...SCRATCH_PAYOUT_ROLES)
  createExport(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Body() dto: ScratchCreatePayoutExportDto) {
    return this.svc.createExport(user, campaignId, dto);
  }

  /** Result file preview — nothing is written. Every refused row is listed with its reason. */
  @Post('payouts/import')
  @HttpCode(HttpStatus.OK)
  @Roles(...SCRATCH_PAYOUT_ROLES)
  @UseInterceptors(LimitedFileInterceptor('file', SPREADSHEET_UPLOAD_MAX_BYTES))
  importPreview(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @UploadedFile() file: Express.Multer.File) {
    return this.svc.importPreview(user, campaignId, file);
  }

  /**
   * Apply — the SAME file again + the preview's fileSha256. 202: applied IN THE BACKGROUND (owner 2026-12-03) through the
   * Downloads pipeline (kind `scratch-payout-apply`), in parts (each its own transaction; a failed part is listed, applied
   * parts stay); the same file uploaded again applies only the rows not applied yet. 409 while another result import of
   * this campaign is queued / running. Progress: GET payouts/imports/:importId/progress; result report on Downloads.
   */
  @Post('payouts/import/confirm')
  @HttpCode(HttpStatus.ACCEPTED)
  @Roles(...SCRATCH_PAYOUT_ROLES)
  @UseInterceptors(LimitedFileInterceptor('file', SPREADSHEET_UPLOAD_MAX_BYTES))
  importConfirm(
    @CurrentUser() user: JwtPayload,
    @Param('campaignId') campaignId: string,
    @UploadedFile() file: Express.Multer.File,
    @Body() dto: ScratchPayoutImportConfirmDto,
  ) {
    return this.svc.importConfirm(user, campaignId, file, dto.fileSha256);
  }

  /** Live progress of a background apply (any admin of the brand may watch it). */
  @Get('payouts/imports/:importId/progress')
  @Roles(...SCRATCH_PAYOUT_ROLES)
  importProgress(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Param('importId') importId: string) {
    return this.svc.importProgress(user, campaignId, importId);
  }

  @Get('payouts/outlets')
  @Roles(...SCRATCH_PAYOUT_ROLES)
  outlet(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Query() q: ScratchPayoutOutletQueryDto) {
    return this.svc.outletLookup(user, campaignId, q.code);
  }

  /** M5 / §5.2b — reason required; 409 while any card of the outlet is in an open payment file. */
  @Post('outlets/:outletId/upi-correction')
  @HttpCode(HttpStatus.OK)
  @Roles(...SCRATCH_PAYOUT_ROLES)
  upiCorrection(
    @CurrentUser() user: JwtPayload,
    @Param('campaignId') campaignId: string,
    @Param('outletId') outletId: string,
    @Body() dto: ScratchUpiCorrectionDto,
  ) {
    return this.svc.correctUpi(user, campaignId, outletId, dto);
  }

  /** §6 rule 4 — APPROVED / CREDITED outlet messages that did not go out. */
  @Get('messages/unsent')
  @Roles(...SCRATCH_PAYOUT_ROLES)
  unsent(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string) {
    return this.messages.listUnsent(user, campaignId);
  }

  /** §6 rule 4 — Gifsy "Send now" (never duplicates a SENT message). */
  @Post('messages/:messageId/send-now')
  @HttpCode(HttpStatus.OK)
  @Roles(...SCRATCH_PAYOUT_ROLES)
  sendNow(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Param('messageId') messageId: string) {
    return this.messages.sendNow(user, campaignId, messageId);
  }
}

/** GET /v1/scratch/payouts/exports/:exportId.xlsx — regenerated from the export's membership; no state change. */
@Controller('scratch/payouts/exports')
@UseGuards(ScratchFeatureGuard)
export class ScratchPayoutFileController {
  constructor(private readonly svc: ScratchPayoutsService) {}

  @Get(':exportId.xlsx')
  @Roles(...SCRATCH_PAYOUT_ROLES)
  async download(@CurrentUser() user: JwtPayload, @Param('exportId') exportId: string): Promise<StreamableFile> {
    const { buffer, filename, contentType } = await this.svc.exportXlsx(user, exportId);
    return new StreamableFile(buffer, { type: contentType, disposition: `attachment; filename="${filename}"` });
  }
}
