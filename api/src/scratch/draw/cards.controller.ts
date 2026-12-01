import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, StreamableFile, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { CurrentUser, JwtPayload } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { LimitedFileInterceptor, SPREADSHEET_UPLOAD_MAX_BYTES } from '../../common/upload-limits';
import { ScratchFeatureGuard } from '../scratch-feature.guard';
import { ScratchCardsService } from './cards.service';
import { CancelScratchBatchDto, CreateScratchCardsDto } from './dto/scratch-cards.dto';

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/**
 * /v1/scratch/setup/campaigns/:campaignId/cards — card creation (M7: denomination + count per club, form or Excel
 * preview/confirm), batches list + cancel (SCRATCH-CARD-MODULE-DESIGN.md §5.1, WP-W3).
 * GIFSY_ADMIN ONLY, assumed into the brand (ScratchFeatureGuard: flag on, else 404; un-assumed ⇒ 400). No GET writes.
 */
@Controller('scratch/setup/campaigns/:campaignId/cards')
@UseGuards(ScratchFeatureGuard)
@Roles('GIFSY_ADMIN')
export class ScratchCardsController {
  constructor(private readonly cards: ScratchCardsService) {}

  /** Pool per club (denominations: created / drawn / remaining) + every batch with its cancel state. */
  @Get()
  summary(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string) {
    return this.cards.summary(user, campaignId);
  }

  /** Form: one batch of lines `{clubId, amountRupees, count}` — all or nothing. */
  @Post()
  create(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Body() dto: CreateScratchCardsDto) {
    return this.cards.createFromForm(user, campaignId, dto);
  }

  @Get('template')
  async template(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string): Promise<StreamableFile> {
    const { buffer, filename } = await this.cards.template(user, campaignId);
    return new StreamableFile(buffer, { type: XLSX_TYPE, disposition: `attachment; filename="${filename}"` });
  }

  /** Preview: every row classified; nothing written. */
  @Post('upload')
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(LimitedFileInterceptor('file', SPREADSHEET_UPLOAD_MAX_BYTES))
  preview(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @UploadedFile() file: Express.Multer.File) {
    return this.cards.preview(user, campaignId, file);
  }

  /** Confirm the preview with the SAME file — refused if anything changed since the preview (stale tab). */
  @Post('upload/:previewId/confirm')
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(LimitedFileInterceptor('file', SPREADSHEET_UPLOAD_MAX_BYTES))
  confirm(
    @CurrentUser() user: JwtPayload,
    @Param('campaignId') campaignId: string,
    @Param('previewId') previewId: string,
    @UploadedFile() file: Express.Multer.File,
  ) {
    return this.cards.confirm(user, campaignId, previewId, file);
  }

  /** Cancel a whole batch — only while every card of it is still in the pool and its values are undrawn. */
  @Post('batches/:batchId/cancel')
  @HttpCode(HttpStatus.OK)
  cancel(
    @CurrentUser() user: JwtPayload,
    @Param('campaignId') campaignId: string,
    @Param('batchId') batchId: string,
    @Body() dto: CancelScratchBatchDto,
  ) {
    return this.cards.cancelBatch(user, campaignId, batchId, dto.reason);
  }
}
