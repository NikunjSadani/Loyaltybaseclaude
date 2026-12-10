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
import { Throttle } from '@nestjs/throttler';
import { LimitedFileInterceptor, SPREADSHEET_UPLOAD_MAX_BYTES } from '../../common/upload-limits';
import { CurrentUser, JwtPayload } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { ScratchOutletsService, SCRATCH_OUTLET_SETUP_ROLES, SCRATCH_SALES_ROLES } from './scratch-outlets.service';
import {
  ScratchOutletListQueryDto,
  ScratchOutletLookupQueryDto,
  ScratchOutletSameShopDto,
  ScratchOutletSearchQueryDto,
  ScratchOutletUndoIdDto,
} from './dto/scratch-outlets.dto';
import { ScratchFeatureGuard } from '../scratch-feature.guard';

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/**
 * Outlet lookup: 60 per minute per rep (owner audit decision 2026-11-30) — keyed per signed-in user by the global
 * IdentityThrottlerGuard, like the redeem steps. Stops a rep (or a stolen session) from enumerating the outlet list.
 */
export const SCRATCH_OUTLET_LOOKUP_THROTTLE = { default: { limit: 60, ttl: 60_000 } };
/**
 * Outlet-list upload preview / confirm: 10 per minute per signed-in user (owner 2026-12-07, now that client admins can
 * upload too) — each parses a spreadsheet of up to SPREADSHEET_UPLOAD_MAX_BYTES; same per-user keying as the lookup.
 */
/**
 * Outlet search (redeem dropdown, mapping switch): 120 per minute per rep — the page debounces typing (~300 ms) so a
 * normal search is a handful of requests; the cap still stops bulk enumeration (≤ 20 rows per request).
 */
export const SCRATCH_OUTLET_SEARCH_THROTTLE = { default: { limit: 120, ttl: 60_000 } };
/** Possible-duplicates check: 6 per minute per signed-in user — it compares a whole campaign's outlets (CPU). */
export const SCRATCH_OUTLET_DUPLICATES_THROTTLE = { default: { limit: 6, ttl: 60_000 } };
export const SCRATCH_OUTLET_UPLOAD_THROTTLE = { default: { limit: 10, ttl: 60_000 } };

/**
 * Scratch cards — outlet-list setup (WP-W2, design §5.1). GIFSY_ADMIN assumed into the client (D8, OQ-4) or the brand's
 * own CLIENT_ADMIN (owner 2026-12-07: head office maintains its outlet list — every action here is plain outlet-list
 * maintenance, so all of them are open to both; tenant = JWT clientId only). MIS_USER / SALES / GIFSY_STAFF refused.
 * ScratchFeatureGuard: `features.scratchCards` must be on (else 404 "not switched on"); un-assumed Gifsy ⇒ 400 "assume
 * a brand". The service re-checks role + tenant.
 */
@Controller('scratch/setup/campaigns/:campaignId/outlets')
@Roles(...SCRATCH_OUTLET_SETUP_ROLES)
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
  @Throttle(SCRATCH_OUTLET_UPLOAD_THROTTLE)
  @UseInterceptors(LimitedFileInterceptor('file', SPREADSHEET_UPLOAD_MAX_BYTES))
  preview(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @UploadedFile() file: Express.Multer.File) {
    return this.svc.preview(user, campaignId, file);
  }

  /** Confirm the preview `previewId` — the SAME file is sent again (SHA-256 checked). Idempotent. */
  @Post('upload/:previewId/confirm')
  @HttpCode(HttpStatus.OK)
  @Throttle(SCRATCH_OUTLET_UPLOAD_THROTTLE)
  @UseInterceptors(LimitedFileInterceptor('file', SPREADSHEET_UPLOAD_MAX_BYTES))
  confirm(
    @CurrentUser() user: JwtPayload,
    @Param('campaignId') campaignId: string,
    @Param('previewId') previewId: string,
    @UploadedFile() file: Express.Multer.File,
  ) {
    return this.svc.confirm(user, campaignId, previewId, file);
  }

  /** Gifsy only: "This new outlet is the same shop as X" (moves its 194R rows + payee to X; audited). */
  @Post(':outletId/same-shop')
  @HttpCode(HttpStatus.OK)
  sameShop(
    @CurrentUser() user: JwtPayload,
    @Param('campaignId') campaignId: string,
    @Param('outletId') outletId: string,
    @Body() body: ScratchOutletSameShopDto,
  ) {
    return this.svc.sameShop(user, campaignId, outletId, body);
  }

  /** Gifsy only: "Undo wrong ID" / undo "same shop" (reverses the latest carry-over from its audit snapshot). */
  @Post(':outletId/undo-id')
  @HttpCode(HttpStatus.OK)
  undoId(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Param('outletId') outletId: string, @Body() body: ScratchOutletUndoIdDto) {
    return this.svc.undoId(user, campaignId, outletId, body);
  }

  /** Possible duplicate outlets (mapping switch ON; non-blocking list for head office). */
  @Get('duplicates')
  @Throttle(SCRATCH_OUTLET_DUPLICATES_THROTTLE)
  duplicates(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string) {
    return this.svc.duplicates(user, campaignId);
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

/** Redeem-form outlet lookup (design §4.1 / §5.2) — SALES only; tenant + campaign scoped; 60/min per rep. ScratchFeatureGuard. */
@Controller('scratch/campaigns/:campaignId/outlets')
@UseGuards(ScratchFeatureGuard)
export class ScratchOutletsLookupController {
  constructor(private readonly svc: ScratchOutletsService) {}

  @Get('lookup')
  @Roles(...SCRATCH_SALES_ROLES)
  @Throttle(SCRATCH_OUTLET_LOOKUP_THROTTLE)
  lookup(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Query() q: ScratchOutletLookupQueryDto) {
    return this.svc.lookup(user, campaignId, q.code, q.outletId);
  }

  /** Searchable outlet dropdown — both switch modes (ON: only outlets the rep may redeem; OFF: the campaign's list). */
  @Get('search')
  @Roles(...SCRATCH_SALES_ROLES)
  @Throttle(SCRATCH_OUTLET_SEARCH_THROTTLE)
  search(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Query() q: ScratchOutletSearchQueryDto) {
    return this.svc.search(user, campaignId, q.q, q.limit);
  }
}
