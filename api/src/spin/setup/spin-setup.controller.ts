import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Patch, Post, Query, Req, Res, StreamableFile, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { CurrentUser, JwtPayload } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { streamObjectResponse } from '../../common/stream-object';
import { LimitedFileInterceptor } from '../../common/upload-limits';
import { trustedClientIp } from '../../scratch/public/scratch-public-limits';
import { SPIN_GIFSY_ROLES } from '../access/spin-access.constants';
import { SpinFeatureGuard } from '../access/spin-feature.guard';
import {
  CloseSpinCampaignDto,
  CreateSpinCampaignDto,
  CreateSpinPrizeDto,
  CreateSpinRuleDto,
  CreateSpinTierDto,
  SpinCampaignImageDto,
  SpinImageQueryDto,
  SpinReasonDto,
  SpinVersionTextDto,
  UpdateSpinCampaignDto,
  UpdateSpinPrizeDto,
  UpdateSpinRuleDto,
  UpdateSpinTierDto,
} from './dto/spin-setup.dto';
import { SPIN_IMAGE_MAX_BYTES } from './spin-images';
import { SpinSetupService } from './spin-setup.service';

/** §10: this very request proves that the edge proxy stamps a visitor IP we can trust. */
const ipOk = (req: Request): boolean => trustedClientIp(req.headers) != null;

/**
 * /v1/spin/setup — wheel campaign setup. GIFSY_ADMIN working inside a client ONLY, reads included: every answer holds win
 * chances, caps and stock. Client = the signed-in user's. Every write returns the fresh campaign detail.
 */
@Controller('spin/setup')
@UseGuards(SpinFeatureGuard)
@Roles(...SPIN_GIFSY_ROLES)
export class SpinSetupController {
  constructor(private readonly setup: SpinSetupService) {}

  @Get('campaigns')
  list(@CurrentUser() user: JwtPayload) {
    return this.setup.listCampaigns(user);
  }

  @Get('campaigns/:id')
  get(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Req() req: Request) {
    return this.setup.getCampaign(user, id, ipOk(req));
  }

  /** One page shows many gift images, so the per-user request limit does not apply. Reads are bounded. */
  @Get('images')
  @SkipThrottle()
  async image(@CurrentUser() user: JwtPayload, @Query() q: SpinImageQueryDto, @Res({ passthrough: true }) res: Response): Promise<StreamableFile> {
    const obj = await this.setup.openImage(user, q.key);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    return streamObjectResponse(res, obj, { type: obj.contentType, disposition: 'inline' });
  }

  @Post('campaigns')
  create(@CurrentUser() user: JwtPayload, @Body() dto: CreateSpinCampaignDto, @Req() req: Request) {
    return this.setup.createCampaign(user, dto, ipOk(req));
  }

  @Patch('campaigns/:id')
  update(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Body() dto: UpdateSpinCampaignDto, @Req() req: Request) {
    return this.setup.updateCampaign(user, id, dto, ipOk(req));
  }

  @Post('campaigns/:id/image')
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(LimitedFileInterceptor('file', SPIN_IMAGE_MAX_BYTES))
  campaignImage(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Body() dto: SpinCampaignImageDto, @UploadedFile() file: Express.Multer.File, @Req() req: Request) {
    return this.setup.setLookImage(user, id, dto.slot, dto.version, file, ipOk(req));
  }

  @Post('campaigns/:id/switch-on')
  @HttpCode(HttpStatus.OK)
  switchOn(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Body() dto: SpinReasonDto, @Req() req: Request) {
    return this.setup.switchCampaign(user, id, 'GO_LIVE', dto, ipOk(req));
  }

  @Post('campaigns/:id/pause')
  @HttpCode(HttpStatus.OK)
  pause(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Body() dto: SpinReasonDto, @Req() req: Request) {
    return this.setup.switchCampaign(user, id, 'PAUSE', dto, ipOk(req));
  }

  @Post('campaigns/:id/resume')
  @HttpCode(HttpStatus.OK)
  resume(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Body() dto: SpinReasonDto, @Req() req: Request) {
    return this.setup.switchCampaign(user, id, 'RESUME', dto, ipOk(req));
  }

  @Post('campaigns/:id/close')
  @HttpCode(HttpStatus.OK)
  close(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Body() dto: CloseSpinCampaignDto, @Req() req: Request) {
    return this.setup.closeCampaign(user, id, dto, ipOk(req));
  }

  @Post('campaigns/:id/tiers')
  createTier(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Body() dto: CreateSpinTierDto, @Req() req: Request) {
    return this.setup.createTier(user, id, dto, ipOk(req));
  }

  @Patch('campaigns/:id/tiers/:tierId')
  updateTier(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Param('tierId') tierId: string, @Body() dto: UpdateSpinTierDto, @Req() req: Request) {
    return this.setup.updateTier(user, id, tierId, dto, ipOk(req));
  }

  /** `?version=` — a body on DELETE can be dropped on the way. */
  @Delete('campaigns/:id/tiers/:tierId')
  deleteTier(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Param('tierId') tierId: string, @Query() q: SpinVersionTextDto, @Req() req: Request) {
    return this.setup.deleteTier(user, id, tierId, q.version, ipOk(req));
  }

  @Post('campaigns/:id/tiers/:tierId/rules')
  createRule(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Param('tierId') tierId: string, @Body() dto: CreateSpinRuleDto, @Req() req: Request) {
    return this.setup.createRule(user, id, tierId, dto, ipOk(req));
  }

  @Patch('campaigns/:id/rules/:ruleId')
  updateRule(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Param('ruleId') ruleId: string, @Body() dto: UpdateSpinRuleDto, @Req() req: Request) {
    return this.setup.updateRule(user, id, ruleId, dto, ipOk(req));
  }

  @Post('campaigns/:id/tiers/:tierId/prizes')
  createPrize(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Param('tierId') tierId: string, @Body() dto: CreateSpinPrizeDto, @Req() req: Request) {
    return this.setup.createPrize(user, id, tierId, dto, ipOk(req));
  }

  @Patch('campaigns/:id/prizes/:prizeId')
  updatePrize(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Param('prizeId') prizeId: string, @Body() dto: UpdateSpinPrizeDto, @Req() req: Request) {
    return this.setup.updatePrize(user, id, prizeId, dto, ipOk(req));
  }

  @Post('campaigns/:id/prizes/:prizeId/retire')
  @HttpCode(HttpStatus.OK)
  retirePrize(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Param('prizeId') prizeId: string, @Body() dto: SpinReasonDto, @Req() req: Request) {
    return this.setup.retirePrize(user, id, prizeId, dto, ipOk(req));
  }

  @Post('campaigns/:id/prizes/:prizeId/image')
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(LimitedFileInterceptor('file', SPIN_IMAGE_MAX_BYTES))
  prizeImage(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Param('prizeId') prizeId: string, @Body() dto: SpinVersionTextDto, @UploadedFile() file: Express.Multer.File, @Req() req: Request) {
    return this.setup.setPrizeImage(user, id, prizeId, dto.version, file, ipOk(req));
  }
}
