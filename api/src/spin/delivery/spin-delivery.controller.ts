/**
 * /v1/spin/delivery/campaigns/:campaignId — sending gifts (SPIN-WHEEL-MODULE-PLAN.md §15). GIFSY_ADMIN inside a client ONLY.
 *
 * ANSWERS
 *   dispatch, dispatches/:id, outcome, parcel, undo-outcome → { claim: ClaimDetail, warnings: string[] }
 *   tax → { version, tax: { treatment, note, recordedAt, recordedByName }, warnings: [] }
 *         Always first 409 NEEDS_CONFIRMATION `confirm: 'confirm'`; repeat with `confirm: true`. `version` = the campaign's.
 *
 *   POST uploads, GET uploads/:id, POST uploads/:id/confirm, POST uploads/:id/discard → DeliveryUpload:
 *   {
 *     id, type: 'DISPATCH' | 'OUTCOME', fileName: string | null,
 *     status: 'PREVIEWED' | 'SAVING' | 'CONFIRMED' | 'DISCARDED',
 *     rowsInFile: number, blankRows: number, ignoredColumns: string[],
 *     counts: { READY, NOT_FILLED, REJECTED, SAVED, NOT_SAVED },      // numbers, over all rows
 *     remaining: number,                                              // rows still to save: 0 unless PREVIEWED or SAVING
 *     readyWithoutMessage: number, savedWithoutMessage: number,       // rows whose outlet NEVER gets a message: blocked mobile, none is made
 *     readyMessagesHeld: number, messagesHeld: number,                // READY / SAVED rows whose message waits, untried, because it cannot go
 *                                                                     // out now. Never also counted above. Read now: 0 once it is set up
 *     messagesHeldReason: string | null,                              // no "dispatched" template, WhatsApp is not set up, or sending is paused
 *                                                                     // All five: 0 or null for OUTCOME files; also in the row's `warnings`
 *     warnings: { code: WarningCode, message: string, count: number }[],
 *                                                                     // WarningCode = 'REPEAT_FILE'
 *                                                                     //   | 'ADDRESS_CHANGED': name, mobile or address differs from the claim
 *                                                                     //   | 'ADDRESS_NOT_COMPARED': the file lacks recipient columns
 *     canConfirm: boolean, canDiscard: boolean, createdAt, confirmedAt: string | null,
 *     rows: DeliveryRow[], page, pageSize, total                      // GET: ?status=&page=&pageSize= (default 1, 50)
 *   }
 *   DeliveryRow = {
 *     rowNumber, claimId: string, winId: string | null, outletName: string | null, giftName: string | null,
 *     status: 'READY' | 'NOT_FILLED' | 'REJECTED' | 'SAVED' | 'NOT_SAVED', reasons: string[], warnings: string[],
 *     courier: string | null, trackingNumber: string | null,          // OUTCOME: of the parcel on its way
 *     on: 'YYYY-MM-DD' | null,                                        // sent on, or outcome date
 *     outcome: 'DELIVERED' | 'FAILED' | null, note: string | null     // OUTCOME files only
 *   }
 *   NOT_FILLED = the row was left as it was downloaded; nothing happens to it. NOT_SAVED = could no longer be saved at confirm.
 *
 *   CONFIRM body { acceptWarnings?: WarningCode[] }. Open warnings → 409 NEEDS_CONFIRMATION
 *   `confirm: 'acceptWarnings'`, `warnings: [...]`. One call works for at most about 40 seconds. When the answer has status SAVING
 *   (remaining > 0), send the same confirm again until it says CONFIRMED. Pressing twice, or again after a crash, is safe. Once
 *   SAVING, it cannot be discarded.
 *   Discard drops the cells of the file (names, mobiles, addresses), so `rejected.xlsx` of a discarded upload answers 422.
 *   GET uploads → { items: { id, type, fileName, status, rowsInFile, saved, rejected, uploadedByName, createdAt, confirmedAt }[] }
 */
import { Body, Controller, Get, Header, HttpCode, HttpStatus, Param, Patch, Post, Query, StreamableFile, UploadedFile, UploadedFiles, UseGuards, UseInterceptors } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { CurrentUser, JwtPayload } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { LimitedFileInterceptor, SPREADSHEET_UPLOAD_MAX_BYTES } from '../../common/upload-limits';
import { SPIN_GIFSY_ROLES } from '../access/spin-access.constants';
import { SpinFeatureGuard } from '../access/spin-feature.guard';
import {
  SpinDeliveryConfirmDto,
  SpinDeliveryUploadDto,
  SpinDeliveryUploadQueryDto,
  SpinDispatchDto,
  SpinDispatchEditDto,
  SpinOutcomeDto,
  SpinParcelDto,
  SpinTaxDto,
  SpinUndoOutcomeDto,
} from './dto/spin-delivery.dto';
import { ProofFilesInterceptor } from './proof-files.interceptor';
import { SpinDeliveryUploadService } from './spin-delivery-upload.service';
import { SpinDeliveryService } from './spin-delivery.service';

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const BULK_THROTTLE = { default: { limit: 20, ttl: 60_000 } };
const xlsx = ({ buffer, filename }: { buffer: Buffer; filename: string }): StreamableFile =>
  new StreamableFile(buffer, { type: XLSX_TYPE, disposition: `attachment; filename="${filename}"` });

@Controller('spin/delivery/campaigns/:campaignId')
@UseGuards(SpinFeatureGuard)
@Roles(...SPIN_GIFSY_ROLES)
export class SpinDeliveryController {
  constructor(
    private readonly delivery: SpinDeliveryService,
    private readonly uploads: SpinDeliveryUploadService,
  ) {}

  @Post('wins/:winId/dispatch')
  @HttpCode(HttpStatus.OK)
  dispatch(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Param('winId') winId: string, @Body() dto: SpinDispatchDto) {
    return this.delivery.dispatch(user, campaignId, winId, dto);
  }

  @Patch('wins/:winId/dispatches/:dispatchId')
  editDispatch(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Param('winId') winId: string, @Param('dispatchId') dispatchId: string, @Body() dto: SpinDispatchEditDto) {
    return this.delivery.editDispatch(user, campaignId, winId, dispatchId, dto);
  }

  @Post('wins/:winId/outcome')
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(ProofFilesInterceptor)
  outcome(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Param('winId') winId: string, @Body() dto: SpinOutcomeDto, @UploadedFiles() proof: Express.Multer.File[]) {
    return this.delivery.outcome(user, campaignId, winId, dto, proof ?? []);
  }

  @Post('wins/:winId/parcel')
  @HttpCode(HttpStatus.OK)
  parcel(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Param('winId') winId: string, @Body() dto: SpinParcelDto) {
    return this.delivery.parcel(user, campaignId, winId, dto);
  }

  @Post('wins/:winId/undo-outcome')
  @HttpCode(HttpStatus.OK)
  undoOutcome(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Param('winId') winId: string, @Body() dto: SpinUndoOutcomeDto) {
    return this.delivery.undoOutcome(user, campaignId, winId, dto);
  }

  @Post('tax')
  @HttpCode(HttpStatus.OK)
  tax(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Body() dto: SpinTaxDto) {
    return this.delivery.tax(user, campaignId, dto);
  }

  // Addresses are inside, and the site's edge cache keeps *.xlsx answers unless told not to.
  @Get('to-send.xlsx')
  @Header('Cache-Control', 'private, no-store')
  async toSend(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string): Promise<StreamableFile> {
    return xlsx(await this.uploads.toSendFile(user, campaignId));
  }

  @Get('on-the-way.xlsx')
  @Header('Cache-Control', 'private, no-store')
  async onTheWay(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string): Promise<StreamableFile> {
    return xlsx(await this.uploads.onTheWayFile(user, campaignId));
  }

  @Get('uploads')
  listUploads(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string) {
    return this.uploads.list(user, campaignId);
  }

  @Post('uploads')
  @HttpCode(HttpStatus.OK)
  @Throttle(BULK_THROTTLE)
  @UseInterceptors(LimitedFileInterceptor('file', SPREADSHEET_UPLOAD_MAX_BYTES))
  preview(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Body() dto: SpinDeliveryUploadDto, @UploadedFile() file: Express.Multer.File) {
    return this.uploads.preview(user, campaignId, dto.type, file);
  }

  @Get('uploads/:uploadId')
  getUpload(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Param('uploadId') uploadId: string, @Query() q: SpinDeliveryUploadQueryDto) {
    return this.uploads.get(user, campaignId, uploadId, q);
  }

  @Post('uploads/:uploadId/confirm')
  @HttpCode(HttpStatus.OK)
  @Throttle(BULK_THROTTLE)
  confirm(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Param('uploadId') uploadId: string, @Body() dto: SpinDeliveryConfirmDto) {
    return this.uploads.confirm(user, campaignId, uploadId, dto.acceptWarnings ?? []);
  }

  @Post('uploads/:uploadId/discard')
  @HttpCode(HttpStatus.OK)
  discard(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Param('uploadId') uploadId: string) {
    return this.uploads.discard(user, campaignId, uploadId);
  }

  @Get('uploads/:uploadId/rejected.xlsx')
  @Header('Cache-Control', 'private, no-store')
  async rejected(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Param('uploadId') uploadId: string): Promise<StreamableFile> {
    return xlsx(await this.uploads.rejectedFile(user, campaignId, uploadId));
  }
}
