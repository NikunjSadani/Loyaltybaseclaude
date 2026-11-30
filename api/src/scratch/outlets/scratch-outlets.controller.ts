import {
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
import { ScratchOutletsService, SCRATCH_SALES_ROLES } from './scratch-outlets.service';
import { ScratchOutletListQueryDto, ScratchOutletLookupQueryDto } from './dto/scratch-outlets.dto';
import { ScratchFeatureGuard } from '../scratch-feature.guard';

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/**
 * Scratch cards — outlet-list setup (WP-W2, design §5.1). GIFSY_ADMIN assumed into the client only (D8, OQ-4).
 * ScratchFeatureGuard: `features.scratchCards` must be on (else 404 "not switched on"); un-assumed ⇒ 400 "assume a
 * brand". The service re-checks role + assumed tenant.
 */
@Controller('scratch/setup/campaigns/:campaignId/outlets')
@Roles('GIFSY_ADMIN')
@UseGuards(ScratchFeatureGuard)
export class ScratchOutletsSetupController {
  constructor(private readonly svc: ScratchOutletsService) {}

  @Get('template')
  async template(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string): Promise<StreamableFile> {
    const { buffer, filename } = await this.svc.template(user, campaignId);
    return new StreamableFile(buffer, { type: XLSX_TYPE, disposition: `attachment; filename="${filename}"` });
  }

  /** Preview: classify every row; nothing is written to the outlet list. */
  @Post('upload')
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(LimitedFileInterceptor('file', SPREADSHEET_UPLOAD_MAX_BYTES))
  preview(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @UploadedFile() file: Express.Multer.File) {
    return this.svc.preview(user, campaignId, file);
  }

  /** Confirm the preview `previewId` — the SAME file is sent again (SHA-256 checked). Idempotent. */
  @Post('upload/:previewId/confirm')
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(LimitedFileInterceptor('file', SPREADSHEET_UPLOAD_MAX_BYTES))
  confirm(
    @CurrentUser() user: JwtPayload,
    @Param('campaignId') campaignId: string,
    @Param('previewId') previewId: string,
    @UploadedFile() file: Express.Multer.File,
  ) {
    return this.svc.confirm(user, campaignId, previewId, file);
  }

  @Get('uploads')
  uploads(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string) {
    return this.svc.uploads(user, campaignId);
  }

  @Get()
  list(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Query() q: ScratchOutletListQueryDto) {
    return this.svc.list(user, campaignId, q);
  }
}

/** Redeem-form outlet lookup (design §4.1 / §5.2) — SALES only; tenant + campaign scoped; mobiles masked. ScratchFeatureGuard. */
@Controller('scratch/campaigns/:campaignId/outlets')
@UseGuards(ScratchFeatureGuard)
export class ScratchOutletsLookupController {
  constructor(private readonly svc: ScratchOutletsService) {}

  @Get('lookup')
  @Roles(...SCRATCH_SALES_ROLES)
  lookup(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Query() q: ScratchOutletLookupQueryDto) {
    return this.svc.lookup(user, campaignId, q.code);
  }
}
