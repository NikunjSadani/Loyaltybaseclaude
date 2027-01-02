import { Body, Controller, Get, HttpCode, HttpStatus, Param, Patch, Post, Query, Res, UploadedFiles, UseGuards, UseInterceptors } from '@nestjs/common';
import type { Response } from 'express';
import { CurrentUser, type JwtPayload } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { streamObjectResponse } from '../../common/stream-object';
import { SPIN_GIFSY_ROLES } from '../access/spin-access.constants';
import { SpinFeatureGuard } from '../access/spin-feature.guard';
import { CloseSpinCampaignDto, SpinReasonDto, SpinVersionDto } from '../setup/dto/spin-setup.dto';
import { SpinClaimDetailService } from './claim-detail.service';
import { SpinClaimFilesService } from './claim-files.service';
import { EditSpinClaimDto, SpinClaimFileLinkDto, SpinClaimFileQueryDto, SpinClaimListQueryDto } from './dto/spin-claims.dto';
import { ClaimFilesInterceptor } from './file-fields.interceptor';
import { SpinClaimsService } from './spin-claims.service';

/** /v1/spin/claims — claim checking (plan §15). GIFSY_ADMIN working inside a client only: every answer holds the winner's PAN. */
@Controller('spin/claims')
@UseGuards(SpinFeatureGuard)
@Roles(...SPIN_GIFSY_ROLES)
export class SpinClaimsController {
  constructor(
    private readonly claims: SpinClaimsService,
    private readonly details: SpinClaimDetailService,
    private readonly files: SpinClaimFilesService,
  ) {}

  @Get('campaigns/:campaignId/wins')
  list(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Query() q: SpinClaimListQueryDto) {
    return this.claims.list(user, campaignId, q);
  }

  @Get('campaigns/:campaignId/wins/:winId')
  detail(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Param('winId') winId: string) {
    return this.details.detail(user, campaignId, winId);
  }

  @Patch('campaigns/:campaignId/wins/:winId')
  @UseInterceptors(ClaimFilesInterceptor({ panPhoto: 1, otherImage: 1 }))
  edit(
    @CurrentUser() user: JwtPayload,
    @Param('campaignId') campaignId: string,
    @Param('winId') winId: string,
    @Body() dto: EditSpinClaimDto,
    @UploadedFiles() files?: Partial<Record<'panPhoto' | 'otherImage', Express.Multer.File[]>>,
  ) {
    return this.claims.edit(user, campaignId, winId, dto, { panPhoto: files?.panPhoto?.[0], otherImage: files?.otherImage?.[0] });
  }

  @Post('campaigns/:campaignId/wins/:winId/check')
  @HttpCode(HttpStatus.OK)
  check(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Param('winId') winId: string, @Body() dto: SpinVersionDto) {
    return this.claims.check(user, campaignId, winId, dto);
  }

  @Post('campaigns/:campaignId/wins/:winId/send-back')
  @HttpCode(HttpStatus.OK)
  sendBack(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Param('winId') winId: string, @Body() dto: SpinReasonDto) {
    return this.claims.sendBack(user, campaignId, winId, dto);
  }

  /** Same body as closing a campaign: `{ version, reason, confirm? }`. */
  @Post('campaigns/:campaignId/wins/:winId/cancel')
  @HttpCode(HttpStatus.OK)
  cancel(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Param('winId') winId: string, @Body() dto: CloseSpinCampaignDto) {
    return this.claims.cancel(user, campaignId, winId, dto);
  }

  /** POST because it records the view. */
  @Post('campaigns/:campaignId/wins/:winId/file-link')
  @HttpCode(HttpStatus.OK)
  fileLink(@CurrentUser() user: JwtPayload, @Param('campaignId') campaignId: string, @Param('winId') winId: string, @Body() dto: SpinClaimFileLinkDto) {
    return this.files.createLink(user, campaignId, winId, dto.fileId);
  }

  /** The address `fileLink` returns, usable in an <img>. */
  @Get('file')
  async file(@CurrentUser() user: JwtPayload, @Query() q: SpinClaimFileQueryDto, @Res({ passthrough: true }) res: Response) {
    const file = await this.files.open(user, q.token);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return streamObjectResponse(res, file, { type: file.type, disposition: file.disposition });
  }
}
