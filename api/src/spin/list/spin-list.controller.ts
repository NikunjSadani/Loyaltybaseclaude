import { Body, Controller, Get, Header, HttpCode, HttpStatus, Param, Patch, Post, Query, StreamableFile, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { CurrentUser, JwtPayload } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { LimitedFileInterceptor, SPREADSHEET_UPLOAD_MAX_BYTES } from '../../common/upload-limits';
import { SPIN_GIFSY_ROLES } from '../access/spin-access.constants';
import { SpinFeatureGuard } from '../access/spin-feature.guard';
import {
  SpinChoicesDto,
  SpinConfirmUploadDto,
  SpinEntryLinkDto,
  SpinEntryListQueryDto,
  SpinEntryMobileDto,
  SpinEntrySpinsDto,
  SpinPickDto,
  SpinUploadFileDto,
  SpinUploadRowsQueryDto,
  UpdateSpinEntryDto,
} from './dto/spin-list.dto';
import { SpinListUploadService } from './spin-list-upload.service';
import { SpinListService } from './spin-list.service';

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
/** Whole-list work: 20 per minute per signed-in user. */
const SPIN_BULK_THROTTLE = { default: { limit: 20, ttl: 60_000 } };

/** /v1/spin/setup/campaigns/:campaignId/outlets — the wheel's outlet list. GIFSY_ADMIN working inside a client ONLY. */
@Controller('spin/setup/campaigns/:campaignId/outlets')
@UseGuards(SpinFeatureGuard)
@Roles(...SPIN_GIFSY_ROLES)
export class SpinListController {
  constructor(
    private readonly entries: SpinListService,
    private readonly uploads: SpinListUploadService,
  ) {}

  @Get()
  list(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Query() q: SpinEntryListQueryDto) {
    return this.entries.list(user, campaignId, q);
  }

  @Get('template')
  async template(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string): Promise<StreamableFile> {
    const { buffer, filename } = await this.uploads.template(user, campaignId);
    return new StreamableFile(buffer, { type: XLSX_TYPE, disposition: `attachment; filename="${filename}"` });
  }

  @Get('picker-options')
  pickerOptions(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string) {
    return this.uploads.pickerOptions(user, campaignId);
  }

  @Get('uploads')
  listUploads(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string) {
    return this.uploads.uploads(user, campaignId);
  }

  @Post('uploads/excel')
  @HttpCode(HttpStatus.OK)
  @Throttle(SPIN_BULK_THROTTLE)
  @UseInterceptors(LimitedFileInterceptor('file', SPREADSHEET_UPLOAD_MAX_BYTES))
  previewFile(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Body() dto: SpinUploadFileDto, @UploadedFile() file: Express.Multer.File) {
    return this.uploads.previewFile(user, campaignId, file, dto.spinsMode);
  }

  @Post('uploads/pick')
  @HttpCode(HttpStatus.OK)
  @Throttle(SPIN_BULK_THROTTLE)
  previewPick(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Body() dto: SpinPickDto) {
    return this.uploads.previewPick(user, campaignId, dto);
  }

  @Get('uploads/:uploadId')
  getUpload(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Param('uploadId') uploadId: string) {
    return this.uploads.getUpload(user, campaignId, uploadId);
  }

  @Get('uploads/:uploadId/rows')
  uploadRows(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Param('uploadId') uploadId: string, @Query() q: SpinUploadRowsQueryDto) {
    return this.uploads.uploadRows(user, campaignId, uploadId, q);
  }

  // The site's edge cache keeps *.xlsx answers unless told not to.
  @Get('uploads/:uploadId/rejected.xlsx')
  @Header('Cache-Control', 'private, no-store')
  async rejected(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Param('uploadId') uploadId: string): Promise<StreamableFile> {
    const { buffer, filename } = await this.uploads.rejectedFile(user, campaignId, uploadId);
    return new StreamableFile(buffer, { type: XLSX_TYPE, disposition: `attachment; filename="${filename}"` });
  }

  @Post('uploads/:uploadId/choices')
  @HttpCode(HttpStatus.OK)
  choose(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Param('uploadId') uploadId: string, @Body() dto: SpinChoicesDto) {
    return this.uploads.choose(user, campaignId, uploadId, dto);
  }

  @Post('uploads/:uploadId/confirm')
  @HttpCode(HttpStatus.OK)
  @Throttle(SPIN_BULK_THROTTLE)
  confirm(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Param('uploadId') uploadId: string, @Body() dto: SpinConfirmUploadDto) {
    return this.uploads.confirm(user, campaignId, uploadId, dto);
  }

  @Post('uploads/:uploadId/discard')
  @HttpCode(HttpStatus.OK)
  discard(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Param('uploadId') uploadId: string) {
    return this.uploads.discard(user, campaignId, uploadId);
  }

  @Patch(':entryId')
  update(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Param('entryId') entryId: string, @Body() dto: UpdateSpinEntryDto) {
    return this.entries.update(user, campaignId, entryId, dto);
  }

  @Post(':entryId/spins')
  @HttpCode(HttpStatus.OK)
  spins(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Param('entryId') entryId: string, @Body() dto: SpinEntrySpinsDto) {
    return this.entries.spins(user, campaignId, entryId, dto);
  }

  @Post(':entryId/mobile')
  @HttpCode(HttpStatus.OK)
  mobile(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Param('entryId') entryId: string, @Body() dto: SpinEntryMobileDto) {
    return this.entries.changeMobile(user, campaignId, entryId, dto);
  }

  @Post(':entryId/link')
  @HttpCode(HttpStatus.OK)
  link(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Param('entryId') entryId: string, @Body() dto: SpinEntryLinkDto) {
    return this.entries.link(user, campaignId, entryId, dto);
  }
}
