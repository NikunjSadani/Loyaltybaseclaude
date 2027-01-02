import { Controller, Get, Header, HttpCode, Param, Post, Query, Res, StreamableFile, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { CurrentUser, type JwtPayload } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { HeavyOp } from '../../common/heavy-op-limiter';
import { streamObjectResponse } from '../../common/stream-object';
import { SPIN_CLIENT_VIEW_ROLES, SPIN_GIFSY_ROLES, SPIN_SALES_ROLES, SPIN_ZONAL_ROLES } from '../access/spin-access.constants';
import { SpinFeatureGuard } from '../access/spin-feature.guard';
import { SpinZonalRead } from '../access/spin-zonal-read.decorator';
import { SpinOutletFiltersDto, SpinOutletListQueryDto, SpinPanPhotoQueryDto, SpinWinnerListQueryDto } from './dto/spin-results.dto';
import { SpinPanPhotoService } from './spin-pan-photo.service';
import { SpinResultsService } from './spin-results.service';

const READERS = [...SPIN_GIFSY_ROLES, ...SPIN_CLIENT_VIEW_ROLES, ...SPIN_SALES_ROLES, ...SPIN_ZONAL_ROLES] as const;
const DOWNLOADERS = [...SPIN_GIFSY_ROLES, ...SPIN_CLIENT_VIEW_ROLES] as const;
const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/** /v1/spin/results — staff reads of the wheel. What each role sees: results-scope.ts (rows) and results-rows.ts (fields). */
@Controller('spin/results')
@UseGuards(SpinFeatureGuard)
export class SpinResultsController {
  constructor(
    private readonly results: SpinResultsService,
    private readonly panPhotos: SpinPanPhotoService,
  ) {}

  @Get('campaigns')
  @Roles(...READERS)
  @SpinZonalRead()
  campaigns(@CurrentUser() user: JwtPayload) {
    return this.results.campaigns(user);
  }

  @Get('campaigns/:campaignId/summary')
  @Roles(...READERS)
  @SpinZonalRead()
  summary(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string) {
    return this.results.summary(user, campaignId);
  }

  @Get('campaigns/:campaignId/outlets')
  @Roles(...READERS)
  @SpinZonalRead()
  outlets(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Query() q: SpinOutletListQueryDto) {
    return this.results.outlets(user, campaignId, q);
  }

  @Get('campaigns/:campaignId/outlets/:entryId')
  @Roles(...READERS)
  @SpinZonalRead()
  outlet(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Param('entryId') entryId: string) {
    return this.results.outlet(user, campaignId, entryId);
  }

  @Get('campaigns/:campaignId/winners')
  @Roles(...READERS)
  @SpinZonalRead()
  winners(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Query() q: SpinWinnerListQueryDto) {
    return this.results.winners(user, campaignId, q);
  }

  @Get('campaigns/:campaignId/export.xlsx')
  @Roles(...DOWNLOADERS)
  @HeavyOp()
  async exportXlsx(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Query() q: SpinOutletFiltersDto) {
    const { buffer, filename } = await this.results.exportXlsx(user, campaignId, q);
    return new StreamableFile(buffer, { type: XLSX_TYPE, disposition: `attachment; filename="${filename}"` });
  }

  /** Carries PAN numbers: Gifsy only, and every download is recorded. */
  @Get('campaigns/:campaignId/ca-winners.xlsx')
  @Header('Cache-Control', 'private, no-store')
  @Roles(...SPIN_GIFSY_ROLES)
  @HeavyOp()
  async caWinnersXlsx(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string) {
    const { buffer, filename } = await this.results.caWinnersXlsx(user, campaignId);
    return new StreamableFile(buffer, { type: XLSX_TYPE, disposition: `attachment; filename="${filename}"` });
  }

  /** POST because it records the view. */
  @Post('campaigns/:campaignId/winners/:winId/pan-photo-link')
  @HttpCode(200)
  @Roles(...SPIN_GIFSY_ROLES)
  panPhotoLink(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Param('winId') winId: string) {
    return this.panPhotos.createLink(user, campaignId, winId);
  }

  /** The address `panPhotoLink` returns, usable in an <img>. */
  @Get('pan-photo')
  @Roles(...SPIN_GIFSY_ROLES)
  async panPhoto(@CurrentUser() user: JwtPayload, @Query() q: SpinPanPhotoQueryDto, @Res({ passthrough: true }) res: Response) {
    const file = await this.panPhotos.open(user, q.token);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return streamObjectResponse(res, file, { type: file.type, disposition: file.disposition });
  }
}
